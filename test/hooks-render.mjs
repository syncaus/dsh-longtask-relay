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

/** Which boot's fake React created a node: its hooks belong to that boot, whatever boot ran last. */
const REACT_OWNERS = new WeakMap()

function createFakeReact() {
  const api = {}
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
    const node = { type, props: merged, children }
    REACT_OWNERS.set(node, api)
    return node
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
  Object.assign(api, { createElement, useState, useRef, useCallback, useEffect, settle, render, renderChild })
  return api
}

let currentReact = null
const isHookOrderError = error => error instanceof Error && error.message.startsWith('hook count changed between renders')

function collectText(node, parts = []) {
  if (node === null || node === undefined || node === false) return parts
  if (typeof node === 'string' || typeof node === 'number') { parts.push(String(node)); return parts }
  if (Array.isArray(node)) { for (const child of node) collectText(child, parts); return parts }
  if (typeof node === 'object') {
    if (typeof node.type === 'function') {
      try { collectText((REACT_OWNERS.get(node) ?? currentReact).renderChild(node.type, node.props), parts) } catch (error) { if (isHookOrderError(error)) throw error /* child owns hooks */ }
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
      try { nodesOf((REACT_OWNERS.get(node) ?? currentReact).renderChild(node.type, node.props), out) } catch (error) { if (isHookOrderError(error)) throw error /* child owns hooks */ }
    }
    nodesOf(node.children, out)
  }
  return out
}

/** Visible text only: ignores props (className/title/aria) and embedded style text. */
function visibleText(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(visibleText).join('')
  if (typeof node === 'object') {
    if (node.type === 'style') return ''
    if (typeof node.type === 'function') return ''
    return visibleText(node.children)
  }
  return ''
}

const findButtons = (tree, text) => nodesOf(tree).filter(node => node.type === 'button' && collectText(node).some(part => part.includes(text)))
const hasClass = (node, cls) => typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(cls)

function dshIcons(react) {
  return new Proxy({}, {
    get: (_target, name) => {
      if (typeof name !== 'string' || !name.startsWith('Icon')) return undefined
      return function DshIcon({ size = 16, className } = {}) {
        return react.createElement('svg', { width: size, height: size, className, 'data-icon': name, 'aria-hidden': true })
      }
    },
  })
}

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
    selectedPanels: [],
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
          if (endpoint === 'relay/sessionView') {
            if (options.sessionViewPending === true) return new Promise(() => {})
            if (typeof options.sessionView === 'function') {
              const answer = options.sessionView(payload?.args?.sessionId)
              if (answer && answer.reject) return Promise.reject(new Error(answer.reject))
              if (answer && answer.pending) return new Promise(() => {})
              return Promise.resolve({ ok: true, value: answer })
            }
            if (options.sessionView !== undefined) return Promise.resolve({ ok: true, value: options.sessionView })
            return Promise.resolve({ ok: true, value: options.planning === true ? planningChainView : activeChainView })
          }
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
    layout: {
      selectPanel: panelId => { env.selectedPanels.push(panelId) },
      selectPanelKey: () => undefined,
      ...(options.panelInfo === undefined ? {} : { panelInfo: options.panelInfo }),
    },
    uiWorkspace: { openSession: sessionId => { env.opened = sessionId } },
    remote: options.remote,
    get: name => (name === 'remote' ? options.remote : name === 'sessions' ? options.sessions : undefined),
    effect: (fn) => { fn() },
    inject: (_deps, callback) => { callback(context) },
  }
  const sandbox = {
    window: { __ModuleLoader__: { load: ({ factory }) => { const icons = dshIcons(react); const plugin = factory(name => { if (name === 'react') return react; if (name === '@deepseek-ai/dsh-client-ui-primitives/client') return icons; throw new Error(`unexpected require(${name})`) }); plugin.apply(context) } }, confirm: () => false },
    console, setInterval: () => 1, clearInterval: () => undefined, setTimeout, clearTimeout, navigator: { clipboard: { writeText: () => Promise.resolve() } },
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  return { registrations, requests, calls, react, env, configStore }
}

/* ───────── merged session tab and the launch dock ───────── */
{
  const { registrations, react } = boot()
  const tabs = registrations.filter(entry => entry.options.name === 'conversation.view')
  assert.equal(tabs.length, 1, 'the two old session tabs are merged into one')
  assert.equal(tabs[0].options.id, 'relay-session')
  assert.equal(tabs[0].options.label(), 'tabSession', 'the tab label comes from the new locale key')
  for (const tab of tabs) {
    await assert.doesNotReject(() => react.settle(tab.component, { sessionId: 'session-1' }), `the "${tab.options.id}" tab must keep its hook order`)
  }
  const taskTree = await react.settle(tabs[0].component, { sessionId: 'session-1' })
  const taskText = collectText(taskTree).join('')
  const taskRoot = nodesOf(taskTree).find(node => hasClass(node, 'rp-session-app'))
  assert.ok(taskRoot && hasClass(taskRoot, 'relay-session-root'), 'the session tab renders inside the native conversation-view root')
  assert.equal(taskRoot.props['data-conversation-composer-overlay'], undefined, 'DSH 0.4 removed the composer overlay marker')
  assert.ok(nodesOf(taskRoot).some(node => hasClass(node, 'relay-session-scroll')) && nodesOf(taskRoot).some(node => hasClass(node, 'relay-session-content')), 'the root owns a scroll region around the content stack')
  const taskStyle = nodesOf(taskTree).find(node => node.type === 'style')
  const taskCssText = taskStyle ? collectText(taskStyle).join('') : ''
  for (const token of ['--dsw-alias-bg-layer-2', '--dsw-alias-label-primary', '--dsw-font-xxs-12', '--dsh-composer-height', 'container: relay-session', 'background: transparent']) {
    assert.ok(taskCssText.includes(token), `the session tab stylesheet uses the native token / layout contract: ${token}`)
  }
  assert.ok(taskCssText.includes('margin-block: 1px calc(-1 * var(--dsh-composer-height, 152px))'), 'the root extends under the composer per the DSH 0.4 conversation-view contract')
  const rootRuleStart = taskCssText.indexOf('.relay-session-root {')
  const rootRule = taskCssText.slice(rootRuleStart, taskCssText.indexOf('}', rootRuleStart) + 1)
  assert.ok(rootRuleStart >= 0 && !rootRule.includes('height: 100%'), 'the conversation view root no longer forces height: 100%')
  assert.ok(!taskCssText.includes('#151517') && !taskCssText.includes('#232324'), 'the session tab no longer hardcodes the panel palette')
  assert.ok(taskText.includes('planModeChip'), 'the session tab shows the plan mode chip')
  assert.ok(taskText.includes('sessionPositionTitle') && taskText.includes('assignedTitle'), 'the session tab shows this session and its assigned features')
  assert.ok(taskText.includes('parentTitle') && taskText.includes('round cap reached'), 'it shows the parent and goal blocker of a delegated session')
}
/* ───────── merged task tab: mainline head with features, waiting/running/idle/retired children, read-only conversation surface ───────── */
{
  const ownText = node => visibleText(node)
  const handlers = new Map()
  const remote = {
    $on: (event, handler) => {
      handlers.set(event, handler)
      return () => { handlers.delete(event) }
    },
  }
  const sessions = { scopeOf: scope => scope?.sessionId ?? null }
  const chain = {
    chainId: 'chain-demo', mode: 'cluster', status: 'active', title: '支付回调重构', objective: '把支付回调改成幂等消费，覆盖重复通知、乱序与失败重放',
    featuresTotal: 7, featuresDone: 3, handoffCount: 2, maxHandoffs: 32, blocker: null, conflicts: [], stall: null, jobs: null,
    pausedBy: null, currentSessionId: 'session-head',
  }
  const view = {
    chain,
    head: { goal: null, planMode: true, goalHeld: false, goalPausedByRelay: false },
    self: {
      sessionId: 'session-head', role: 'initializer', loaded: true, running: true, pressureRatio: 0.62, peakRatio: 0.78, compactions: 2, planMode: false,
      goal: { phase: 'active', activation: 'armed', roundsStarted: 3, maxGoalRounds: 16 },
    },
    parent: null,
    children: [
      {
        sessionId: 'session-run', role: 'worker', index: 2, parentSessionId: 'session-prev-head', loaded: true, running: true, pressureRatio: 0.33, peakRatio: 0.5,
        compactions: 1, planMode: false, goal: { phase: 'active', activation: 'armed', roundsStarted: 2, maxGoalRounds: 16 },
        features: ['F006'], featuresPassed: 0, featureList: [{ id: 'F006', title: '回调审计日志', passes: false }],
      },
      {
        sessionId: 'session-idle', role: 'worker', index: 3, parentSessionId: 'session-head', loaded: true, running: false, pressureRatio: 0.12, peakRatio: 0.2,
        compactions: 0, planMode: false, goal: null,
        features: ['F004'], featuresPassed: 1, featureList: [{ id: 'F004', title: '失败重放任务', passes: true }],
      },
      {
        sessionId: 'session-wait', role: 'worker', index: 1, parentSessionId: 'session-head', loaded: true, running: false, pressureRatio: 0.2, peakRatio: 0.3,
        compactions: 0, planMode: false,
        goal: { phase: 'blocked', activation: 'disarmed', roundsStarted: 4, maxGoalRounds: 8, blockedMessage: '等待你批准联网' },
        features: ['F005'], featuresPassed: 0, featureList: [{ id: 'F005', title: '重放限流与退避', passes: false }],
      },
      {
        sessionId: 'session-old', role: 'worker', index: 1, parentSessionId: 'session-head', loaded: false, running: false, retiredAt: '2026-12-25T01:00:00.000Z',
        retireReason: 'handoff', peakRatio: 0.7, pressureRatio: 0, compactions: 2, planMode: false, goal: null,
        features: [], featuresPassed: 0, featureList: [],
      },
    ],
    assignedFeatures: [],
    mainlineFeatures: [
      { id: 'F001', title: '回调签名校验', passes: true, evidence: 'npm test -- sign', verify: 'npm test', coverage: 'full', acceptedBy: null },
      { id: 'F002', title: '幂等表与唯一约束', passes: true, evidence: '重复通知只处理一次', verify: 'npm test', coverage: 'partial', acceptedBy: null },
      { id: 'F003', title: '乱序通知缓冲队列', passes: true, evidence: '乱序验证通过', verify: 'npm test', coverage: 'partial', acceptedBy: 'human', acceptedAt: '2026-12-25T00:00:00.000Z' },
      { id: 'F007', title: '端到端回归套件', passes: false, evidence: null, verify: 'npm test -- reorder', coverage: 'full', acceptedBy: null },
    ],
    openFeatures: [],
  }
  const app = boot({ sessionView: view, remote, sessions })
  const approvals = handlers.get('approval/request')
  const waitForever = new Promise(() => {})
  approvals.call({ sessionId: 'session-wait' }, { toolName: 'bash', callId: 'call-wait', reason: '需要联网下载依赖' }, () => waitForever)
  const tab = app.registrations.find(entry => entry.options.id === 'relay-session')
  const tree = await app.react.settle(tab.component, { sessionId: 'session-head' })
  const text = collectText(tree).join('')

  // Chain header
  const header = nodesOf(tree).find(node => hasClass(node, 'rp-session-chain'))
  assert.ok(header, 'the merged tab opens with a compact chain header card')
  assert.ok(nodesOf(header).some(node => hasClass(node, 'rp-status-pill') && hasClass(node, 'rp-run')), 'the header keeps the chain status pill tone')
  assert.ok(collectText(header).join('').includes('支付回调重构') && collectText(header).join('').includes('幂等'), 'the header shows title and objective')
  assert.ok(collectText(header).join('').includes('modeCluster') && collectText(header).join('').includes('planModeChip'), 'the header shows mode and plan mode')
  assert.ok(ownText(nodesOf(header).find(node => hasClass(node, 'rp-session-progress-text'))).includes('3/7'), 'the header shows chain feature progress')
  assert.ok(ownText(nodesOf(header).find(node => hasClass(node, 'rp-session-progress-text'))).includes('2/32'), 'the header shows handoff progress')
  findButtons(header, 'viewInPanel')[0].props.onClick()
  assert.deepEqual(Array.from(app.env.selectedPanels), ['relay'], 'the panel action switches to the relay panel')

  // This session: position, role, live context and goal
  const selfCard = nodesOf(tree).find(node => hasClass(node, 'rp-session-card') && collectText(node).join('').includes('sessionPositionTitle'))
  assert.ok(selfCard, 'the merged tab shows this session card')
  const selfText = collectText(selfCard).join('')
  for (const key of ['posMainline', 'role_initializer', 'posCurrent', 'state_running', 'goal_active', 'goalArmed', 'goalRounds 3/16']) {
    assert.ok(selfText.includes(key), `the session card shows ${key}`)
  }
  assert.ok(nodesOf(selfCard).some(node => hasClass(node, 'rp-session-dot-live')), 'a running session uses the live dot')
  assert.equal(ownText(nodesOf(selfCard).find(node => hasClass(node, 'rp-session-v'))), '62%', 'the context gauge shows the pressure ratio')
  assert.ok(selfText.includes('peak') && selfText.includes('78%') && selfText.includes('compactions') && selfText.includes('2'), 'the session card shows peak and compactions')
  assert.ok(selfText.includes('mainlineTitle') === false && selfText.includes('parentTitle') === false, 'a mainline session shows neither parent nor child position')

  // Owned features: read-only rows with coverage tags and a one-line proof; no panel-level writes.
  const featuresCard = nodesOf(tree).find(node => hasClass(node, 'rp-session-card') && collectText(node).join('').includes('mainlineTitle'))
  assert.ok(featuresCard, 'the merged tab shows the owned-features card')
  const featuresText = collectText(featuresCard).join('')
  assert.ok(featuresText.includes('mainlineNote'), 'the mainline card explains who owns undelegated features')
  assert.equal(ownText(nodesOf(featuresCard).find(node => hasClass(node, 'rp-session-count'))), '3/4', 'the feature card counts passed over owned features')
  const rows = nodesOf(featuresCard).filter(node => node.type === 'li' && hasClass(node, 'rp-session-feature'))
  assert.equal(rows.length, 4, 'one row per owned feature')
  assert.ok(hasClass(rows[0], 'is-done'), 'a passed feature row is marked done')
  assert.ok(collectText(rows[0]).join('').includes('evidence') && collectText(rows[0]).join('').includes('npm test -- sign'), 'a passed row shows its evidence as proof')
  assert.ok(collectText(rows[1]).join('').includes('coverage_partial') && nodesOf(rows[1]).some(node => hasClass(node, 'rp-pill') && hasClass(node, 'rp-amber')), 'pending partial coverage is an amber tag')
  assert.ok(collectText(rows[2]).join('').includes('coverage_partial') && collectText(rows[2]).join('').includes('acceptedByHuman') && nodesOf(rows[2]).some(node => hasClass(node, 'rp-pill') && hasClass(node, 'rp-green')), 'human-accepted partial coverage is a green tag')
  assert.ok(!hasClass(rows[3], 'is-done') && collectText(rows[3]).join('').includes('verify') && collectText(rows[3]).join('').includes('npm test -- reorder'), 'an open row shows its verify command')
  assert.equal(nodesOf(featuresCard).filter(node => node.type === 'button').length, 0, 'the feature list has no inline accept / verify / reclaim actions')
  assert.equal(findButtons(tree, 'reclaim').length, 0, 'the conversation tab no longer offers reclaim')
  assert.equal(findButtons(tree, 'verifyFeatureSummary').length, 0, 'the conversation tab no longer embeds verify editing')

  // Downstream: sorted by urgency, waiting pill, inherited workers note, retired folded away.
  const downstream = nodesOf(tree).find(node => hasClass(node, 'rp-session-downstream'))
  assert.ok(downstream, 'a mainline head with children shows the downstream section')
  assert.ok(collectText(tree).join('').includes('childrenClusterNote'), 'inherited cluster workers are explained')
  const summaryPills = nodesOf(nodesOf(downstream).find(node => hasClass(node, 'rp-session-downstream-summary'))).filter(node => hasClass(node, 'rp-pill'))
  assert.equal(summaryPills.length, 3, 'the downstream summary shows waiting, running and idle counts')
  assert.ok(hasClass(summaryPills[0], 'rp-amber') && hasClass(summaryPills[1], 'rp-blue') && hasClass(summaryPills[2], 'rp-gray'), 'the summary pills carry their semantic tones')
  const ids = nodesOf(downstream).filter(node => hasClass(node, 'rp-session-child-id')).map(ownText)
  assert.deepEqual(ids, ['wait', 'run', 'idle', 'old'], 'waiting children sort first, then running, idle, and retired last')
  const cards = nodesOf(downstream).filter(node => node.type === 'article' && hasClass(node, 'rp-session-child'))
  assert.equal(cards.length, 4, 'every child renders as a compact card')
  const waitingCard = cards[0]
  const waitingText = collectText(waitingCard).join('')
  for (const key of ['sessionWaitApproval', 'state_idle', 'role_worker', 'goal_blocked', 'goalDisarmed', '等待你批准联网', 'F005', '重放限流与退避']) {
    assert.ok(waitingText.includes(key), `the waiting child card shows ${key}`)
  }
  assert.ok(hasClass(waitingCard, 'rp-card'), 'a child card uses the rp-card surface')
  const runningCard = cards[1]
  const runningText = collectText(runningCard).join('')
  for (const key of ['state_running', '33%', '50%', 'compactions', 'F006', '回调审计日志', 'goal_active', 'goalArmed']) {
    assert.ok(runningText.includes(key), `the running child card shows ${key}`)
  }
  assert.ok(nodesOf(runningCard).some(node => hasClass(node, 'rp-session-dot-live')), 'a running child has the live dot')
  const idleCard = cards[2]
  assert.ok(collectText(idleCard).join('').includes('state_idle') && collectText(idleCard).join('').includes('F004') && !collectText(idleCard).join('').includes('goalTitle'), 'an idle child shows its done feature and no empty goal block')
  assert.ok(nodesOf(idleCard).some(node => node.type === 'li' && hasClass(node, 'rp-session-child-feature') && hasClass(node, 'is-done')), 'a passed child feature is marked done')
  const retired = nodesOf(downstream).find(node => node.type === 'details' && hasClass(node, 'rp-session-retired'))
  assert.ok(retired && collectText(nodesOf(retired).find(node => node.type === 'summary')).join('').includes('sessionRetiredGroup'), 'retired children fold into a retired group')
  const retiredText = collectText(cards[3]).join('')
  assert.ok(hasClass(cards[3], 'is-retired') && retiredText.includes('state_retired') && !retiredText.includes('F002'), 'the retired card keeps its own state and no borrowed features')
  findButtons(waitingCard, 'openSession')[0].props.onClick()
  assert.equal(app.env.opened, 'session-wait', 'opening a waiting child goes to that child session')
  // No engine writes happen just by opening this page.
  assert.equal(app.requests.filter(request => /reclaim|acceptCoverage|setVerify|continueWorker|approveCommands/.test(request.endpoint)).length, 0, 'the merged tab is read-only')
}
/* ───────── merged task tab: handed-over mainline, empty worker, loading, error retry, no chain and deleted chain ───────── */
{
  const chain = {
    chainId: 'chain-demo', mode: 'relay', status: 'active', title: '已交接的主线任务', objective: '验证交接后的入口',
    featuresTotal: 2, featuresDone: 1, handoffCount: 1, maxHandoffs: 32, blocker: null, conflicts: [], stall: null, jobs: null,
    pausedBy: null, currentSessionId: 'session-next',
  }
  const view = {
    chain,
    head: { goal: null, planMode: false, goalHeld: false, goalPausedByRelay: false },
    self: {
      sessionId: 'session-prev', role: 'initializer', loaded: false, running: false, retiredAt: '2026-12-25T02:00:00.000Z', retireReason: 'manual',
      pressureRatio: 0, peakRatio: 0.7, compactions: 1, planMode: false, goal: null,
    },
    parent: null,
    children: [],
    assignedFeatures: [],
    mainlineFeatures: [
      { id: 'F001', title: '已交接功能', passes: true, evidence: 'ok', verify: 'npm test', coverage: 'full', acceptedBy: null },
      { id: 'F002', title: '待继续功能', passes: false, evidence: null, verify: 'npm test', coverage: 'full', acceptedBy: null },
    ],
    openFeatures: [],
  }
  const app = boot({ sessionView: view })
  const tab = app.registrations.find(entry => entry.options.id === 'relay-session')
  const tree = await app.react.settle(tab.component, { sessionId: 'session-prev' })
  const text = visibleText(tree)
  for (const key of ['posMainline', 'state_retired', 'reason_manual', 'posSuccessor', 'noGoal']) {
    assert.ok(text.includes(key), `a handed-over mainline shows ${key}`)
  }
  const relations = nodesOf(tree).filter(node => hasClass(node, 'rp-session-relation'))
  assert.equal(relations.length, 1, 'the handed-over session shows one successor relation')
  assert.equal(visibleText(nodesOf(relations[0]).find(node => hasClass(node, 'rp-session-rel-id'))), 'next', 'the successor is shown by its short id')
  assert.ok(!nodesOf(tree).some(node => hasClass(node, 'rp-session-retired')), 'no retired-children section on a mainline with no children')
  const emptyDown = nodesOf(tree).find(node => hasClass(node, 'rp-session-downstream-empty'))
  assert.ok(emptyDown && visibleText(emptyDown).includes('noChildrenTitle') && visibleText(emptyDown).includes('noChildrenNotCurrent'), 'a non-current head explains why nothing can be delegated and has a calm empty downstream note')
  findButtons(relations[0], 'open')[0].props.onClick()
  assert.equal(app.env.opened, 'session-next', 'the successor relation opens the successor session')
  assert.ok(!nodesOf(tree).some(node => hasClass(node, 'rp-session-children-grid')), 'no children grid without children')
  assert.equal(findButtons(tree, 'reclaim').length, 0)
}
{
  // A delegated worker with no assigned features and no children: calm empty feature line and no downstream section.
  const handlers = new Map()
  const remote = { $on: (event, handler) => { handlers.set(event, handler); return () => { handlers.delete(event) } } }
  const view = {
    chain: { chainId: 'chain-demo', mode: 'relay', status: 'active', title: '执行中的子任务', objective: '', featuresTotal: 1, featuresDone: 0, handoffCount: 0, maxHandoffs: 32, blocker: null, currentSessionId: 'session-head' },
    head: { goal: null, planMode: false, goalHeld: false, goalPausedByRelay: false },
    self: { sessionId: 'session-kid', role: 'worker', loaded: true, running: true, pressureRatio: 0.05, peakRatio: 0.05, compactions: 0, planMode: false, goal: null },
    parent: { sessionId: 'session-head', role: 'initializer', loaded: true, running: false, pressureRatio: 0.2, peakRatio: 0.3 },
    children: [], assignedFeatures: [], mainlineFeatures: [], openFeatures: [],
  }
  const app = boot({ sessionView: view, remote })
  const tab = app.registrations.find(entry => entry.options.id === 'relay-session')
  const tree = await app.react.settle(tab.component, { sessionId: 'session-kid' })
  const text = collectText(tree).join('')
  for (const key of ['posChild', 'parentTitle', 'assignedTitle', 'sessionNoFeatures', 'noGoal']) {
    assert.ok(text.includes(key), `a worker with no features shows ${key}`)
  }
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-session-relation')), 'a child shows its parent relation')
  assert.ok(!nodesOf(tree).some(node => hasClass(node, 'rp-session-downstream') || hasClass(node, 'rp-session-downstream-empty')), 'a child with no children omits the downstream section entirely')
}
{
  const tab = boot({ sessionViewPending: true })
  const component = tab.registrations.find(entry => entry.options.id === 'relay-session')
  const tree = await tab.react.settle(component.component, { sessionId: 'session-1' })
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-session-skeleton')), 'before the first payload arrives the tab shows the rp skeleton')
  assert.ok(nodesOf(tree).some(node => node.props?.role === 'status' && node.props?.['aria-label'] === 'loading'), 'the skeleton announces itself as loading')
}
{
  const app = boot({ sessionView: null })
  const tab = app.registrations.find(entry => entry.options.id === 'relay-session')
  const tree = await app.react.settle(tab.component, { sessionId: 'plain-session' })
  const text = collectText(tree).join('')
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-session-state')), 'a session outside every chain gets the calm empty state')
  assert.ok(text.includes('noChainTitle') && text.includes('noChainBody'), 'the empty state explains that the session is not in a relay chain')
  findButtons(tree, 'openPanel')[0].props.onClick()
  assert.deepEqual(Array.from(app.env.selectedPanels), ['relay'], 'the empty state offers a way to the relay panel')
}
{
  const app = boot({ sessionView: { chain: null, deleted: { chainId: 'chain-old', title: '旧任务链', deletedAt: '2026-12-24T00:00:00.000Z' } } })
  const tab = app.registrations.find(entry => entry.options.id === 'relay-session')
  const tree = await app.react.settle(tab.component, { sessionId: 'session-1' })
  const text = collectText(tree).join('')
  assert.ok(text.includes('deletedChainTitle') && text.includes('deletedChainBody'), 'a deleted chain gets its own state card with the restore explanation')
  assert.ok(!nodesOf(tree).some(node => hasClass(node, 'rp-session-chain')), 'a deleted chain draws no chain header')
  findButtons(tree, 'openPanel')[0].props.onClick()
  assert.deepEqual(Array.from(app.env.selectedPanels), ['relay'], 'the deleted state links to the relay panel for restore')
}
{
  let calls = 0
  const successView = {
    chain: { chainId: 'chain-demo', mode: 'relay', status: 'active', title: '重试后可见的任务链', objective: '验证重试', featuresTotal: 1, featuresDone: 0, handoffCount: 0, maxHandoffs: 32, blocker: null, currentSessionId: 'session-head' },
    head: { goal: null, planMode: false, goalHeld: false, goalPausedByRelay: false },
    self: { sessionId: 'session-head', role: 'initializer', loaded: true, running: false, pressureRatio: 0.1, peakRatio: 0.1, compactions: 0, planMode: false, goal: null },
    parent: null, children: [], assignedFeatures: [], mainlineFeatures: [], openFeatures: [],
  }
  const app = boot({ sessionView: () => { calls += 1; return calls === 1 ? { reject: 'transport down' } : successView } })
  const tab = app.registrations.find(entry => entry.options.id === 'relay-session')
  let tree = await app.react.settle(tab.component, { sessionId: 'session-head' })
  let text = collectText(tree).join('')
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-notice') && hasClass(node, 'rp-red')), 'a first-load failure shows the rp error notice')
  assert.ok(text.includes('transport down'), 'the error text is shown')
  findButtons(tree, 'refresh')[0].props.onClick()
  tree = await app.react.settle(tab.component, { sessionId: 'session-head' })
  text = collectText(tree).join('')
  assert.ok(calls >= 2 && text.includes('重试后可见的任务链'), 'refresh retries the session view load and renders the content')
  assert.ok(!nodesOf(tree).some(node => hasClass(node, 'rp-notice') && hasClass(node, 'rp-red')), 'the error notice clears after a successful retry')
}

{
  const planning = boot({ planning: true })
  const dock = planning.registrations.find(entry => entry.options.id === 'relay-launch')
  const tree = await planning.react.settle(dock.component, { sessionId: 'session-plan' })
  const text = collectText(tree)
  assert.ok(text.includes('launchDockTitle'), 'the planning head must see the launch dock')
  const launchCss = nodesOf(tree).find(node => node.type === 'style')?.props?.children
  assert.equal(typeof launchCss, 'string', 'the dock ships its stylesheet')
  const dockRule = launchCss.match(/(?:^|\n)\.relay-launch-dock\s*\{[^}]*\}/)?.[0]
  assert.ok(dockRule, 'the dock has its own width rule')
  for (const token of ['--dsh-composer-side-clearance', '--dsh-composer-dock-inset', '--dsh-composer-card-max-width']) {
    assert.ok(dockRule.includes(token), `the launch plan card follows the composer dock width (${token})`)
  }
  assert.ok(!/max-width:\s*\d/.test(dockRule), 'the launch plan card is not narrowed by a fixed pixel max-width')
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
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-ov-page')), 'the panel opens on the overview')
  assert.ok(findButtons(tree, 'rpNavOverview')[0].props.className.includes('rp-active'), 'the overview nav entry is active on open')
  findButtons(tree, 'rpInbox')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  const text = collectText(tree)
  assert.ok(text.includes('rpInbox'), 'the rail still opens the inbox')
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
  let tree = await app.react.settle(panel.component, {})
  findButtons(tree, 'rpInbox')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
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

/* ───────── timing readouts: finished chain and feature end times, durations, live/open states ───────── */
{
  const doneChain = {
    chainId: 'chain-done', status: 'done', title: 'timed chain', objective: 'know when it ended', cwd: 'D:/demo',
    featuresTotal: 2, featuresDone: 1, handoffCount: 1, maxHandoffs: 32, coveragePartial: 0, blocker: null, sessions: 1,
    currentSessionId: 'session-1', createdAt: '2026-12-27T06:00:00.000Z', finishedAt: '2026-12-27T07:30:00.000Z',
    updatedAt: '2026-12-27T08:00:00.000Z',
    sessionsDetail: [{ sessionId: 'session-1', role: 'initializer', running: false, loaded: true, pressureRatio: 0.2, peakRatio: 0.4 }],
  }
  const features = [
    { id: 'F001', title: 'finished task', passes: true, evidence: 'ran', verify: 'npm test', coverage: 'full', acceptedBy: null, acceptance: ['works'], completedAt: '2026-12-27T06:15:00.000Z' },
    { id: 'F002', title: 'open task', passes: false, evidence: null, verify: 'npm test', coverage: 'full', acceptedBy: null, acceptance: ['still open'], completedAt: null },
  ]
  const detail = {
    chain: doneChain, features, commands: [],
    sessions: [{ sessionId: 'session-1', role: 'initializer', running: false, loaded: true, pressureRatio: 0.2, peakRatio: 0.4 }],
    handoff: null, problems: [], defects: [],
  }
  const app = boot({ chains: { chains: [doneChain] }, detail })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  const doneRow = nodesOf(tree).find(node => hasClass(node, 'rp-ov-done-row'))
  assert.ok(doneRow, 'the overview lists the finished chain')
  const doneMeta = visibleText(nodesOf(doneRow).find(node => hasClass(node, 'rp-ov-done-meta')))
  assert.ok(doneMeta.includes('rpFinishedShort') && doneMeta.includes('rpElapsed') && doneMeta.includes('1 durHour 30 durMin'), 'the finished row shows the end time and total duration')
  doneRow.props.onClick()
  tree = await app.react.settle(panel.component, {})
  const headerMeta = visibleText(nodesOf(tree).find(node => hasClass(node, 'rp-ws-meta')))
  assert.ok(headerMeta.includes('rpChainEndedAt') && headerMeta.includes('rpElapsed') && headerMeta.includes('1 durHour 30 durMin'), 'the chain header shows the end time and duration')
  findButtons(tree, 'rpOverview')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  const facts = visibleText(nodesOf(tree).find(node => hasClass(node, 'rp-facts-card')))
  assert.ok(facts.includes('createdAt') && facts.includes('rpChainEndedAt') && facts.includes('rpElapsed'), 'the facts card shows start, end and duration')
  findButtons(tree, 'rpFeatures')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  const timed = nodesOf(tree).filter(node => hasClass(node, 'rp-ftime'))
  assert.equal(timed.length, 2, 'every feature row has the time column')
  assert.ok(visibleText(timed[0]).includes('rpFinishedShort'), 'a finished feature shows when it completed')
  assert.ok(String(timed[0].props.title).includes('rpFinishedAt'), 'the feature row keeps the full completion time in its title')
  assert.equal(visibleText(timed[1]), '', 'an open feature has no completion time')
  nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-frow') && visibleText(node).includes('F001')).props.onClick()
  tree = await app.react.settle(panel.component, {})
  let drawer = visibleText(nodesOf(tree).find(node => hasClass(node, 'rp-drawer')))
  assert.ok(drawer.includes('rpTaskTime') && drawer.includes('rpFinishedAt') && drawer.includes('rpSinceChainStart'), 'the feature drawer shows its timing section')
  assert.ok(drawer.includes('15 durMin') && drawer.includes('durSec'), 'the drawer shows how long after the chain start the feature finished')
  nodesOf(tree).find(node => hasClass(node, 'rp-drawer-close')).props.onClick()
  tree = await app.react.settle(panel.component, {})
  nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-frow') && visibleText(node).includes('F002')).props.onClick()
  tree = await app.react.settle(panel.component, {})
  drawer = visibleText(nodesOf(tree).find(node => hasClass(node, 'rp-drawer')))
  assert.ok(drawer.includes('rpTaskTime') && drawer.includes('rpTaskNotFinished'), 'an open feature says it has not finished yet')
}

/* ───────── finished chains stay calm even when their head session is reused and running ───────── */
for (const status of ['done', 'failed']) {
  const chain = {
    chainId: `chain-${status}-running`, status, title: 'reused head session', objective: 'keep finished cards calm', cwd: 'D:/demo',
    featuresTotal: 1, featuresDone: 1, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null, sessions: 1,
    currentSessionId: 'session-1', finishedAt: '2026-12-29T09:05:00.000Z', updatedAt: '2026-12-29T11:41:16.000Z',
    sessionsDetail: [{ sessionId: 'session-1', role: 'initializer', running: true, loaded: true, pressureRatio: 0.3, peakRatio: 0.4 }],
  }
  const detail = {
    chain, commands: [], sessions: chain.sessionsDetail, handoff: null, problems: [], defects: [],
    features: [{ id: 'F001', title: 'done task', passes: true, verify: 'npm test', coverage: 'full', acceptedBy: null, acceptance: ['works'] }],
  }
  const app = boot({ chains: { chains: [chain] }, detail })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  const tree = await app.react.settle(panel.component, {})
  const railItem = nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-chain-item'))
  assert.ok(railItem, `a ${status} chain is listed in the rail`)
  assert.ok(!hasClass(railItem, 'rp-running'), `a ${status} chain shows no running glow when its reused head session is running`)
  assert.ok(!nodesOf(railItem).some(node => hasClass(node, 'rp-ci-live')), `a ${status} chain shows no live dot when its reused head session is running`)
}
{
  const chain = {
    chainId: 'chain-active-running', status: 'active', title: 'live chain', objective: 'show live work', cwd: 'D:/demo',
    featuresTotal: 1, featuresDone: 0, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null, sessions: 1,
    currentSessionId: 'session-1',
    sessionsDetail: [{ sessionId: 'session-1', role: 'initializer', running: true, loaded: true, pressureRatio: 0.3, peakRatio: 0.4 }],
  }
  const detail = {
    chain, commands: [], sessions: chain.sessionsDetail, handoff: null, problems: [], defects: [],
    features: [{ id: 'F001', title: 'open task', passes: false, verify: 'npm test', coverage: 'full', acceptedBy: null, acceptance: ['works'] }],
  }
  const app = boot({ chains: { chains: [chain] }, detail })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  const tree = await app.react.settle(panel.component, {})
  const railItem = nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-chain-item'))
  assert.ok(railItem && hasClass(railItem, 'rp-running'), 'an active chain with a running head still shows the running glow')
  assert.ok(nodesOf(railItem).some(node => hasClass(node, 'rp-ci-live')), 'an active chain with a running head still shows the live dot')
}

/* ───────── estimated finish: lists, chain header/facts, feature row and drawer show the projection ───────── */
{
  const now = Date.now()
  const finishAt = new Date(now + 2 * 3600 * 1000 + 15 * 60 * 1000).toISOString()
  const overdueAt = new Date(now - 5 * 60 * 1000).toISOString()
  const chain = {
    chainId: 'chain-eta', status: 'active', title: 'eta chain', objective: 'know the finish', cwd: 'D:/demo',
    featuresTotal: 2, featuresDone: 1, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null, sessions: 1,
    currentSessionId: 'session-1', createdAt: new Date(now - 3600 * 1000).toISOString(), estimateFinishAt: finishAt,
    updatedAt: new Date(now - 60 * 1000).toISOString(),
    sessionsDetail: [{ sessionId: 'session-1', role: 'initializer', running: true, loaded: true, pressureRatio: 0.3, peakRatio: 0.4 }],
  }
  const features = [
    { id: 'F001', title: 'passed task', passes: true, evidence: 'ran', verify: 'npm test', coverage: 'full', acceptedBy: null, acceptance: ['ok'], completedAt: new Date(now - 10 * 60 * 1000).toISOString() },
    { id: 'F002', title: 'open task', passes: false, evidence: null, verify: 'npm test', coverage: 'full', acceptedBy: null, acceptance: ['ok'], completedAt: null },
  ]
  const detail = {
    chain, features, commands: [], sessions: chain.sessionsDetail, handoff: null, problems: [], defects: [],
    estimate: {
      samples: 3, featureMs: 60000, finishAt, remaining: 1,
      features: {
        F001: { finishAt: new Date(now - 10 * 60 * 1000).toISOString() },
        F002: { startedAt: new Date(now - 70 * 60 * 1000).toISOString(), finishAt: overdueAt, overdue: true },
      },
      lanes: [],
    },
  }
  const app = boot({ chains: { chains: [chain] }, detail })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  const railItem = nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-chain-item'))
  assert.ok(railItem && visibleText(railItem).includes('rpEstimateShort'), 'the rail chain row shows the estimated finish')
  const overviewCountdown = nodesOf(tree).find(node => hasClass(node, 'rp-ov-countdown'))
  assert.ok(overviewCountdown && visibleText(overviewCountdown).includes('rpCountdownLabel'), 'the overview hero shows the live finish countdown')
  assert.match(visibleText(overviewCountdown), /\d{2}:\d{2}:\d{2}/, 'the countdown renders hours, minutes and seconds')
  const card = nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-ov-chain'))
  assert.ok(card && visibleText(card).includes('rpEstimateFinish'), 'the overview chain card shows the estimated finish')
  card.props.onClick()
  tree = await app.react.settle(panel.component, {})
  const headerSub = visibleText(nodesOf(tree).find(node => hasClass(node, 'rp-ws-sub')))
  assert.ok(headerSub.includes('rpEstimateFinish') && headerSub.includes('rpEstimateIn'), 'the chain header shows the estimated finish and time left')
  findButtons(tree, 'rpOverview')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  const facts = visibleText(nodesOf(tree).find(node => hasClass(node, 'rp-facts-card')))
  assert.ok(facts.includes('rpEstimateFinish') && facts.includes('rpEstimateIn'), 'the facts card shows the estimated finish and time left')
  findButtons(tree, 'rpFeatures')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  const cols = nodesOf(tree).filter(node => hasClass(node, 'rp-ftime'))
  assert.equal(cols.length, 2, 'every feature row has the time column')
  assert.ok(visibleText(cols[0]).includes('rpFinishedShort'), 'a passed feature still shows its completion time')
  assert.ok(visibleText(cols[1]).includes('rpEstimateOverdue'), 'an open feature whose estimate has passed shows that instead of a past time')
  assert.ok(String(cols[1].props.title).includes('rpFeatureEstimate'), 'the feature row names the estimate in its title')
  const openRow = nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-frow') && visibleText(node).includes('F002'))
  openRow.props.onClick()
  tree = await app.react.settle(panel.component, {})
  const drawer = visibleText(nodesOf(tree).find(node => hasClass(node, 'rp-drawer')))
  assert.ok(drawer.includes('rpTaskNotFinished') && drawer.includes('rpFeatureEstimate') && drawer.includes('rpEstimateOverdue'), 'the open feature drawer shows its projected end and that the estimate has passed')

  for (const status of ['paused', 'awaiting_acceptance']) {
    // Keep the real backend shape: the detail still computes the raw estimate, only the working-state gate hides it.
    const stoppedChain = { ...chain, chainId: `chain-${status}`, status, pausedBy: status === 'paused' ? 'human' : null, estimateFinishAt: finishAt }
    const stoppedDetail = { ...detail, chain: stoppedChain }
    const stopped = boot({ chains: { chains: [stoppedChain] }, detail: stoppedDetail })
    const stoppedPanel = stopped.registrations.find(entry => entry.options.name === 'main')
    let stoppedTree = await stopped.react.settle(stoppedPanel.component, {})
    const stoppedText = collectText(stoppedTree)
    assert.ok(!stoppedText.includes('rpEstimateFinish') && !stoppedText.includes('rpEstimateShort') && !stoppedText.includes('rpEstimateOverdue'), `a ${status} chain shows no finish estimate in the lists`)
    nodesOf(stoppedTree).find(node => node.type === 'button' && hasClass(node, 'rp-chain-item')).props.onClick()
    stoppedTree = await stopped.react.settle(stoppedPanel.component, {})
    assert.ok(!visibleText(nodesOf(stoppedTree).find(node => hasClass(node, 'rp-ws-head'))).includes('rpEstimateFinish'), `a ${status} chain header hides the estimate`)
    findButtons(stoppedTree, 'rpOverview')[0].props.onClick()
    stoppedTree = await stopped.react.settle(stoppedPanel.component, {})
    const stoppedFacts = nodesOf(stoppedTree).find(node => hasClass(node, 'rp-facts-card'))
    if (stoppedFacts) assert.ok(!visibleText(stoppedFacts).includes('rpEstimateFinish'), `a ${status} chain facts card hides the estimate`)
    findButtons(stoppedTree, 'rpFeatures')[0].props.onClick()
    stoppedTree = await stopped.react.settle(stoppedPanel.component, {})
    const stoppedCols = nodesOf(stoppedTree).filter(node => hasClass(node, 'rp-ftime'))
    assert.equal(visibleText(stoppedCols[1]), '', `a ${status} chain does not project its open feature`)
  }
}

/* ───────── timing: a passed feature whose completion time cannot be recovered is not called unfinished ───────── */
{
  const chain = {
    chainId: 'chain-legacy-time', status: 'done', title: 'legacy chain', objective: 'old chain', cwd: 'D:/demo',
    featuresTotal: 1, featuresDone: 1, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null, sessions: 1,
    currentSessionId: 'session-1', createdAt: '2026-12-20T06:00:00.000Z', finishedAt: '2026-12-20T07:00:00.000Z',
    updatedAt: '2026-12-20T07:00:00.000Z',
    sessionsDetail: [{ sessionId: 'session-1', role: 'initializer', running: false, loaded: true, pressureRatio: 0.2, peakRatio: 0.4 }],
  }
  const detail = {
    chain,
    features: [{ id: 'F001', title: 'old passed feature', passes: true, evidence: 'ran', verify: 'npm test', coverage: 'full', acceptedBy: null, acceptance: ['ok'], completedAt: null }],
    commands: [], sessions: chain.sessionsDetail, handoff: null, problems: [], defects: [],
  }
  const app = boot({ chains: { chains: [chain] }, detail })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-ov-done-row')).props.onClick()
  tree = await app.react.settle(panel.component, {})
  findButtons(tree, 'rpFeatures')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-frow')).props.onClick()
  tree = await app.react.settle(panel.component, {})
  const drawer = visibleText(nodesOf(tree).find(node => hasClass(node, 'rp-drawer')))
  assert.ok(drawer.includes('rpTaskTimeUnknown') && !drawer.includes('rpTaskNotFinished'), 'a passed feature without its completion instant says the time is unknown, never that it is unfinished')
}

/* ───────── new panel: partial coverage inbox card sends only pending ids ───────── */
{
  const features = [
    { id: 'F001', title: 'review accepted', passes: true, evidence: 'ran', verify: 'npm test', coverage: 'partial', acceptedBy: 'review', acceptedAt: '2026-12-21T10:29:26.000Z' },
    { id: 'F002', title: 'human accepted', passes: true, evidence: 'ran', verify: 'npm test', coverage: 'partial', acceptedBy: 'human', acceptedAt: '2026-12-21T10:00:00.000Z' },
    { id: 'F003', title: 'unstamped human', passes: true, evidence: 'ran', verify: 'npm test', coverage: 'partial', acceptedBy: 'human', acceptedAt: null },
    { id: 'F004', title: 'pending', passes: true, evidence: 'ran', verify: 'npm test', coverage: 'partial', acceptedBy: null, acceptedAt: null },
  ]
  // The light list payload is where attention comes from: a chain waiting on coverage says so in waitingOn.
  const chain = {
    chainId: 'chain-1', status: 'active', title: 'demo', objective: 'ship it', cwd: 'D:/demo',
    featuresTotal: 4, featuresDone: 3, handoffCount: 1, maxHandoffs: 32, coveragePartial: 3,
    blocker: null, sessions: 1, currentSessionId: 'session-1', commandsPending: 0, waitingOn: ['coverage'],
    sessionsDetail: [{ sessionId: 'session-1', role: 'initializer', running: false, loaded: true, pressureRatio: 0.3, peakRatio: 0.4 }],
  }
  const app = boot({ chains: { chains: [chain] }, detail: { chain, features, commands: [], sessions: [], handoff: null } })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  findButtons(tree, 'rpInbox')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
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
  findButtons(tree, 'rpInbox')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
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

/* ───────── new panel: default overview landing, update placement, feature attention filter and inline accept ───────── */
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
  assert.ok(findButtons(tree, 'rpNavOverview')[0].props.className.includes('rp-active'), 'the panel opens on the overview')
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-ov-page')), 'even with nothing to handle the panel stays on the overview')
  assert.ok(!nodesOf(tree).some(node => hasClass(node, 'rp-ws-title')), 'the panel no longer jumps into the most recent active chain on open')
  assert.ok(collectText(tree).join('').includes('idle task'), 'the active chain is still listed on the overview')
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
  // #3: React keeps a child by its place in the page: a banner that comes or goes must not move the form, or what was typed in it is gone.
  const placeOf = root => nodesOf(root).find(node => hasClass(node, 'rp-page')).children.findIndex(child => child?.type === formNode.type)
  const place = placeOf(tree)
  assert.ok(place > 0, 'the form is a child of the page')
  formNode.props.ctx.setActionError('refused')
  tree = await app.react.settle(panel.component, {})
  assert.ok(collectText(tree).join('|').includes('actionFailed: refused'), 'the banner shows')
  assert.equal(placeOf(tree), place, 'the form keeps its place beside a banner')
  formNode.props.ctx.setActionError(null)
  tree = await app.react.settle(panel.component, {})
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
  // #2: a credential not stored reads 「未设置」, and its button offers to set one; it read 「已设置」, the text of a stored one.
  assert.match(collectText(formTree).join('|'), /rpSecretNotSet\|button\|[^|]*\|rpSecretSetAction/, 'the button beside a credential not stored offers to set it')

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

  // DSH #8 Q3: follow-up sessions come with built-in prompts, so turning them on asks for nothing else.
  fieldInput('aftercareEnabled').props.onChange({ target: { checked: true } })
  formTree = await app.react.settle(formNode.type, formNode.props)
  text = collectText(formTree).join('|')
  assert.ok(findButtons(formTree, 'rpSaveApply')[0].props.disabled !== true, 'no prompt file is needed to save')

  // DSH #8 Q1: the model reviews run on: checked as typed, with the Host's models offered.
  fieldInput('reviewModel').props.onChange({ target: { value: 'strong' } })
  formTree = await app.react.settle(formNode.type, formNode.props)
  assert.ok(collectText(formTree).join('|').includes('cfgErrReviewModel'), 'a model without its provider is explained inline')
  assert.ok(findButtons(formTree, 'rpSaveApply')[0].props.disabled === true, 'and blocks saving')
  fieldInput('reviewModel').props.onChange({ target: { value: 'other/strong high' } })
  formTree = await app.react.settle(formNode.type, formNode.props)
  assert.ok(findButtons(formTree, 'rpSaveApply')[0].props.disabled !== true)
  assert.equal(fieldInput('reviewModel').props.list, 'rp-set-field-reviewModel-models')

  // X10: settings nothing reads any more are neither shown nor written back.
  assert.ok(!text.includes('autoContinue') && !text.includes('headMode'), 'retired settings are not shown')

  assert.ok(findButtons(formTree, 'rpFeishuTest').length === 1, 'the Feishu test card stays on the page')

  // The Plugins page card shares the same editor, labels and validation.
  const card = app.registrations.find(entry => entry.options.name === 'plugins.bundle.config')
  let cardTree = await app.react.settle(card.component, { view: 'page' })
  const cardText = collectText(cardTree).join('|')
  assert.ok(cardText.includes('cfg_group_gates_title') && cardText.includes('cfg_requireCommandApproval_label'), 'the host plugin page card uses the same translated settings')
  assert.ok(cardText.includes('rpSecretSet'), 'the host card also shows stored credentials as set')
  assert.match(cardText, /rpSecretNotSet\|button\|[^|]*\|rpSecretSetAction/, 'the button beside a credential not stored offers to set it on the host card too')
  assert.ok(nodesOf(cardTree).some(node => node.type === 'input' && node.props.id === 'relay-field-wrapupRatio'), 'the host card keeps its own field ids')
  findButtons(cardTree, 'rpSecretChange')[0].props.onClick()
  cardTree = await app.react.settle(card.component, { view: 'page' })
  const cardSecret = nodesOf(cardTree).find(node => node.type === 'input' && node.props.type === 'password')
  assert.ok(cardSecret && cardSecret.props.value === '' && String(cardSecret.props.id).startsWith('relay-field-'), 'changing a stored credential on the host card also starts blank')
  findButtons(cardTree, 'rpSecretCancel')[0].props.onClick()
  cardTree = await app.react.settle(card.component, { view: 'page' })
  assert.equal(nodesOf(cardTree).filter(node => node.type === 'input' && node.props.type === 'password').length, 0, 'cancelling closes the host card credential editor')
}

/* ───────── new panel: animated overview home (all chains, shared capacity, finished list, empty and unknown-capacity states) ───────── */
{
  const now = new Date().toISOString()
  const leg = (sessionId, role, running, extra = {}) => ({
    sessionId, role, index: extra.index ?? 0, running, loaded: true, retiredAt: null,
    peakRatio: extra.peak ?? 0.4, parentSessionId: extra.parent ?? null,
  })
  const base = {
    mode: 'relay', maxHandoffs: 32, coveragePartial: 0, blocker: null, updatedAt: now, createdAt: now,
  }
  const running = {
    ...base, chainId: 'chain-run', status: 'active', mode: 'cluster', title: '支付回调重构', objective: '幂等回调与重放防护', cwd: 'D:/work/payments',
    featuresTotal: 4, featuresDone: 2, handoffCount: 1, sessions: 2, currentSessionId: 'run-head',
    sessionsDetail: [leg('run-head', 'initializer', false, { index: 1, peak: 0.52 }), leg('run-w1', 'worker', true, { index: 2, parent: 'run-head', peak: 0.47 })],
  }
  const paused = {
    ...base, chainId: 'chain-paused', status: 'paused', pausedBy: 'blocked', title: '发布前灰度确认', objective: '确认后继续放量', cwd: 'D:/work/release',
    featuresTotal: 6, featuresDone: 3, handoffCount: 2, sessions: 1, currentSessionId: 'paused-head',
    blocker: { kind: 'external', who: 'human', action: '等你确认是否继续发布' },
    sessionsDetail: [leg('paused-head', 'initializer', false, { index: 1, peak: 0.66 })],
  }
  const planning = {
    ...base, chainId: 'chain-plan', status: 'planning', mode: 'cluster', title: '数据大屏改版', objective: '拆分并行组', cwd: 'D:/work/board',
    featuresTotal: 2, featuresDone: 0, handoffCount: 0, sessions: 1, currentSessionId: 'plan-head',
    sessionsDetail: [leg('plan-head', 'initializer', true, { index: 0, peak: 0.18 })],
  }
  const done = {
    ...base, chainId: 'chain-done', status: 'done', title: '订单导出流式 XLSX', objective: '导出', cwd: 'D:/work/export',
    featuresTotal: 4, featuresDone: 4, handoffCount: 3, sessions: 1, currentSessionId: 'done-head', review: { outcome: 'passed' },
    sessionsDetail: [leg('done-head', 'initializer', false, { index: 1 })],
  }
  const failed = {
    ...base, chainId: 'chain-fail', status: 'failed', title: '发布流水线改造', objective: '发布', cwd: 'D:/work/release',
    featuresTotal: 2, featuresDone: 1, handoffCount: 0, lastError: 'verify 失败', sessions: 1, currentSessionId: 'fail-head',
    sessionsDetail: [leg('fail-head', 'initializer', false, { index: 1 })],
  }
  const app = boot({ chains: { chains: [running, paused, planning, done, failed], capacity: { max: 4, used: 3 } } })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  assert.ok(findButtons(tree, 'rpNavOverview').length === 1, 'the rail offers the overview alongside the inbox')
  assert.ok(findButtons(tree, 'rpInbox').length === 1, 'the rail still offers the inbox')
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-ov-page')), 'opening the panel goes straight to the overview page')
  assert.ok(findButtons(tree, 'rpNavOverview')[0].props.className.includes('rp-active'), 'the overview nav entry is active on open')
  let text = collectText(tree).join('')
  for (const key of ['rpOvTitle', 'rpOvEyebrow', 'rpOvRingLabel', 'rpOvCapTitle', 'rpOvCapBadge', 'rpOvActiveTitle', 'rpOvDoneTitle', 'rpOvMetricHandoffs', 'rpOvTrackLabel']) {
    assert.ok(text.includes(key), `the overview shows ${key}`)
  }
  for (const title of ['支付回调重构', '发布前灰度确认', '数据大屏改版', '订单导出流式 XLSX', '发布流水线改造']) {
    assert.ok(text.includes(title), `the overview lists ${title}`)
  }
  const ownText = node => collectText(node).filter(part => part !== node.props?.className).join('')
  // Overall progress across every chain: 10 of 18 features done.
  const valueNode = nodesOf(tree).find(node => hasClass(node, 'rp-ov-orbit-value'))
  assert.equal(ownText(valueNode), '56%', 'the ring shows the overall feature percentage')
  const ring = nodesOf(tree).find(node => hasClass(node, 'rp-ov-ring-progress'))
  assert.ok(ring && Math.abs(ring.props.strokeDashoffset - 2 * Math.PI * 64 * (1 - 0.56)) < 0.05, 'the ring arc is drawn to the displayed percentage')
  assert.equal(ring.props.style['--rp-ov-o'], String(ring.props.strokeDashoffset), 'the ring-draw animation targets the computed arc')
  // KPI tiles: active chains, running sessions (head + worker; retired or idle ones excluded), handoffs, attention.
  const kpiValues = nodesOf(tree).filter(node => hasClass(node, 'rp-ov-kpi-value')).map(ownText)
  assert.deepEqual(kpiValues.slice(0, 3), ['3', '2', '6'], 'KPI tiles count active chains, running sessions and handoffs')
  const attentionCount = Number(kpiValues[3])
  assert.ok(attentionCount >= 1, 'a paused chain with a blocker counts as waiting for the human')
  // Shared capacity: four places, three radiating rays, none hot yet.
  const rays = nodesOf(tree).find(node => hasClass(node, 'rp-ov-rays'))
  assert.ok(rays, 'an occupied pool draws the CPU-radiating illustration')
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-ov-ray')).length, 3, 'one thin ray radiates per occupied place')
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-ov-ray-node')).length, 3, 'every ray connects to one mini terminal at its far end')
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-ov-node-screen')).length, 3, 'the far-end nodes are drawn as tiny computer screens')
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-ov-socket')).length, 4, 'one socket ring dot per place of the global limit')
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-ov-socket-on')).length, 3, 'three sockets are lit')
  assert.ok(!hasClass(rays, 'rp-ov-rays-full'), 'rays are calm while a place is free')
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-ov-cpu')), 'the illustration centres on a CPU')
  assert.match(nodesOf(tree).find(node => hasClass(node, 'rp-ov-ray-stage')).props.style['--rp-ray-tone'], /var\(--red\)/, 'the illustration warms towards red as the pool fills')
  assert.ok(!nodesOf(tree).some(node => hasClass(node, 'rp-ov-cap-idle-body')), 'an occupied pool keeps the illustration instead of the standby banner')
  const capFigure = nodesOf(tree).find(node => hasClass(node, 'rp-ov-cap-figure'))
  assert.equal(ownText(capFigure), '3/ 4', 'the capacity figure reads used and limit')
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-ov-cap-badge')), 'the capacity card is marked shared')
  // Active cards: only the three live chains, each clickable. Finished chains get their own compact list.
  const cards = nodesOf(tree).filter(node => node.type === 'button' && hasClass(node, 'rp-ov-chain'))
  assert.equal(cards.length, 3, 'one card per active chain')
  assert.equal(nodesOf(tree).filter(node => node.type === 'button' && hasClass(node, 'rp-ov-done-row')).length, 2, 'finished and failed chains share the finished list')
  const runningCard = cards.find(node => collectText(node).join('').includes('支付回调重构'))
  assert.ok(hasClass(runningCard, 'rp-ov-chain-live'), 'a chain with a running session gets the live treatment')
  assert.equal(nodesOf(runningCard).filter(node => hasClass(node, 'rp-ov-leg') && hasClass(node, 'rp-run')).length, 1, 'its running worker is marked running')
  assert.equal(nodesOf(runningCard).filter(node => hasClass(node, 'rp-ov-leg') && hasClass(node, 'rp-idle')).length, 1, 'its idle head stays calm')
  assert.ok(nodesOf(runningCard).some(node => hasClass(node, 'rp-ov-eq')), 'a live card carries the animated level meter')
  assert.ok(nodesOf(runningCard).some(node => node.props?.style?.width === '50%'), 'the progress bar is drawn at the chain percentage')
  // The active list is an orchestrator: each chain is a four-stage pipeline lane with flowing links while it runs.
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-orch')), 'the active section is an orchestrator canvas')
  assert.equal(nodesOf(tree).filter(node => node.type === 'button' && hasClass(node, 'rp-orch-lane')).length, 3, 'one pipeline lane per active chain')
  assert.equal(nodesOf(runningCard).filter(node => hasClass(node, 'rp-orch-stage')).length, 4, 'a lane lays out the four orchestration stages')
  assert.equal(nodesOf(runningCard).filter(node => hasClass(node, 'rp-orch-link')).length, 3, 'three connectors join the four stages')
  assert.equal(nodesOf(runningCard).filter(node => hasClass(node, 'rp-orch-link-live')).length, 1, 'only the running segment of the pipeline carries the animated flow')
  assert.ok(nodesOf(runningCard).some(node => hasClass(node, 'rp-orch-node-live')), 'a running session node pulses inside the pipeline')
  assert.ok(nodesOf(runningCard).some(node => hasClass(node, 'rp-orch-ghost')), 'stages without a live session show a standby node')
  assert.equal(nodesOf(cards.find(node => collectText(node).join('').includes('发布前灰度确认'))).filter(node => hasClass(node, 'rp-orch-link-live')).length, 0, 'a paused lane has no animated flow')
  assert.ok(!hasClass(cards.find(node => collectText(node).join('').includes('发布前灰度确认')), 'rp-ov-chain-live'), 'a paused chain is not animated as live')
  // The attention chip leads back to the inbox.
  const attentionChip = findButtons(tree, 'rpOvChipAttention')[0]
  assert.ok(attentionChip, 'the hero offers a shortcut to the items waiting for the human')
  attentionChip.props.onClick()
  tree = await app.react.settle(panel.component, {})
  text = collectText(tree).join('')
  assert.ok(!nodesOf(tree).some(node => hasClass(node, 'rp-ov-page')) && text.includes('rpInbox'), 'the attention chip returns to the inbox')
  // A card opens that chain's workspace.
  findButtons(tree, 'rpNavOverview')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-ov-chain')).props.onClick()
  tree = await app.react.settle(panel.component, {})
  tree = await app.react.settle(panel.component, {})
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-ws-title')) && collectText(tree).join('').includes('支付回调重构'), 'a chain card opens that chain in the workspace')
  assert.ok(collectText(tree).join('').includes('rpOverview'), 'opening from the overview lands on the chain overview tab')
}
{
  // A reviewing chain places the running reviewer in the review stage and warms the acceptance gate.
  const now = new Date().toISOString()
  const chain = {
    chainId: 'chain-review', status: 'reviewing', mode: 'relay', title: '评审中的链', objective: '复核交付', cwd: 'D:/work/review',
    featuresTotal: 2, featuresDone: 2, handoffCount: 1, maxHandoffs: 32, coveragePartial: 0, blocker: null, sessions: 2, currentSessionId: 'review-head',
    createdAt: now, updatedAt: now,
    sessionsDetail: [
      { sessionId: 'review-head', role: 'initializer', index: 1, running: false, loaded: true, retiredAt: null, peakRatio: 0.3 },
      { sessionId: 'review-rev', role: 'reviewer', index: 2, running: true, loaded: true, retiredAt: null, peakRatio: 0.4 },
    ],
  }
  const app = boot({ chains: { chains: [chain] } })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  const tree = await app.react.settle(panel.component, {})
  const lane = nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-orch-lane'))
  assert.ok(lane, 'a reviewing chain still renders as an orchestration lane')
  const reviewStage = nodesOf(lane).find(node => hasClass(node, 'rp-orch-stage-review'))
  assert.ok(nodesOf(reviewStage).some(node => hasClass(node, 'rp-ov-leg') && hasClass(node, 'rp-run')), 'the running reviewer is a live node of the review stage')
  assert.ok(nodesOf(lane).some(node => hasClass(node, 'rp-orch-stage') && hasClass(node, 'rp-orch-stage-gate')), 'the lane keeps the acceptance stage')
  assert.equal(nodesOf(lane).filter(node => hasClass(node, 'rp-orch-link-live')).length, 2, 'the flow reaches through the review segment')
  assert.ok(nodesOf(lane).some(node => hasClass(node, 'rp-orch-ghost') && hasClass(node, 'rp-orch-active')), 'the acceptance gate warms while the review is open')
}
{
  // A full pool turns the occupied slots amber and marks the state full.
  const chain = {
    chainId: 'chain-solo', status: 'active', title: 'solo', objective: 'one task', cwd: 'D:/solo',
    featuresTotal: 2, featuresDone: 1, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null, sessions: 2, currentSessionId: 'solo-head',
    sessionsDetail: [
      { sessionId: 'solo-head', role: 'initializer', index: 1, running: false, loaded: true, retiredAt: null, peakRatio: 0.3 },
      { sessionId: 'solo-w', role: 'worker', index: 2, running: true, loaded: true, retiredAt: null, peakRatio: 0.4 },
    ],
  }
  const app = boot({ chains: { chains: [chain], capacity: { max: 2, used: 2 } } })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  findButtons(tree, 'rpNavOverview')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-ov-ray')).length, 2, 'one ray per occupied place')
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-ov-ray-node')).length, 2, 'every ray connects to one mini terminal')
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-ov-socket')).length, 2, 'one socket per place of the limit')
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-ov-socket-on')).length, 2, 'every socket is lit when the pool is full')
  assert.ok(hasClass(nodesOf(tree).find(node => hasClass(node, 'rp-ov-rays')), 'rp-ov-rays-full'), 'the CPU and every ray turn hot when the pool is full')
  assert.equal(nodesOf(tree).find(node => hasClass(node, 'rp-ov-ray-stage')).props.style['--rp-ray-tone'], 'var(--red)', 'a full pool renders in red')
  assert.ok(collectText(tree).join('').includes('rpOvCapFull'), 'the card says the pool is full and work queues')
  assert.ok(hasClass(nodesOf(tree).find(node => hasClass(node, 'rp-ov-cap-figure')), 'rp-ov-cap-full'), 'the figure takes the full tone')
}
{
  // Light occupancy stays on the cool end of the scale.
  const app = boot({ chains: { chains: [], capacity: { max: 4, used: 1 } } })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  findButtons(tree, 'rpNavOverview')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  const stage = nodesOf(tree).find(node => hasClass(node, 'rp-ov-ray-stage'))
  assert.ok(stage, 'one occupied place still draws the radiating illustration')
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-ov-ray')).length, 1, 'one occupied place draws one ray')
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-ov-ray-node')).length, 1, 'one occupied place draws one connected terminal')
  assert.equal(stage.props.style['--rp-ray-tone'], 'color-mix(in oklab, var(--amber) 50%, var(--accent))', 'a lightly loaded pool stays cool rather than red')
}
{
  // No capacity in the payload (an older Host) hides the card instead of inventing a limit.
  const app = boot()
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  findButtons(tree, 'rpNavOverview')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-ov-page')), 'the overview still renders without a capacity payload')
  assert.ok(!nodesOf(tree).some(node => hasClass(node, 'rp-ov-cap')), 'no capacity card is drawn when the Host sent no figure')
}
{
  // No chains yet: the overview keeps its hero and guidance, with no chain cards or finished list.
  const app = boot({ chains: { chains: [], capacity: { max: 4, used: 0 } } })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  findButtons(tree, 'rpNavOverview')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  const text = collectText(tree).join('')
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-ov-empty')), 'an empty overview offers the getting-started card')
  assert.ok(text.includes('rpNoChains') && text.includes('relay_start'), 'the getting-started card explains how to begin')
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-ov-chain')).length, 0, 'no chain cards on an empty overview')
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-ov-done-row')).length, 0, 'no finished rows on an empty overview')
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-ov-rays')).length, 0, 'an idle pool radiates no rays')
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-ov-cap-idle-body')).length, 1, 'an idle pool shows its illustrated standby banner instead')
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-ov-idle-art')), 'the standby banner includes the resting CPU illustration')
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-ov-cpu')), 'the standby illustration centres on a CPU')
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-ov-idle-socket')).length, 4, 'the resting CPU shows one unlit socket per place')
  const idleCapText = visibleText(nodesOf(tree).find(node => hasClass(node, 'rp-ov-cap-idle-body')))
  assert.ok(idleCapText.includes('rpOvCapIdleTitle') && idleCapText.includes('rpOvCapIdleSub'), 'the standby banner invites the first task and explains the automatic lighting')
  assert.equal(visibleText(nodesOf(tree).find(node => hasClass(node, 'rp-ov-cap-figure'))), '0/ 4', 'the idle pool still shows its zero usage and limit')
  assert.equal(collectText(nodesOf(tree).find(node => hasClass(node, 'rp-ov-orbit-value'))).filter(part => !part.startsWith('rp-ov-')).join(''), '0%', 'an empty overview reads zero progress')
}

{
  // The orchestrator names the task the running session is on, so the overview shows what is being done, not just which role is busy.
  const now = new Date().toISOString()
  const chain = {
    chainId: 'chain-task', status: 'active', mode: 'cluster', title: '每日任务提醒', objective: '接入消息通道', cwd: 'D:/work/task',
    featuresTotal: 2, featuresDone: 1, handoffCount: 1, maxHandoffs: 32, coveragePartial: 0, blocker: null,
    sessions: 2, currentSessionId: 'task-head', createdAt: now, updatedAt: now,
    sessionsDetail: [
      { sessionId: 'task-head', role: 'initializer', index: 1, running: false, loaded: true, retiredAt: null, peakRatio: 0.2 },
      { sessionId: 'task-worker', role: 'worker', index: 2, running: true, loaded: true, retiredAt: null, peakRatio: 0.4, parentSessionId: 'task-head' },
    ],
  }
  const detail = {
    chain,
    features: [
      { id: 'F01', title: '搭好每日任务提醒', passes: true, verify: 'npm test', coverage: 'full', acceptance: ['ok'] },
      { id: 'F02', title: '接入消息通道并验证送达', passes: false, assignedSessionId: 'task-worker', verify: 'npm run e2e', coverage: 'full', acceptance: ['ok'] },
    ],
    commands: [],
    sessions: chain.sessionsDetail,
    truthDir: 'D:/work/task/.relay/chain-task',
    handoff: null,
  }
  const app = boot({ chains: { chains: [chain], capacity: { max: 4, used: 1 } }, detail })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  findButtons(tree, 'rpNavOverview')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  assert.ok(app.requests.some(request => request.endpoint === 'relay/chainDetail' && request.args?.chainId === 'chain-task'), 'the overview fetches the detail of an active chain so it knows the task')
  const lane = nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-orch-lane'))
  const nowBlock = nodesOf(lane).find(node => hasClass(node, 'rp-orch-now'))
  assert.ok(nowBlock, 'the lane shows the running task strip')
  const nowText = visibleText(nowBlock)
  assert.ok(nowText.includes('rpOrchNowTask') && nowText.includes('F02') && nowText.includes('接入消息通道并验证送达'), 'the task strip names the current feature and its title')
  assert.ok(nowText.includes('npm run e2e'), 'the task strip includes the verification command')
  assert.ok(nowText.includes('state_running'), 'the task strip carries the live state of the session on that task')
  const workerNode = nodesOf(lane).find(node => hasClass(node, 'rp-orch-node') && node.props?.['data-role'] === 'worker')
  assert.ok(workerNode && visibleText(workerNode).includes('F02'), 'the running worker node tags the feature it is working on')
}

{
  // Parallel workers each show the task they own, side by side, instead of collapsing to one task.
  const now = new Date().toISOString()
  const chain = {
    chainId: 'chain-parallel', status: 'active', mode: 'cluster', title: '并行任务链', objective: '两条线一起做', cwd: 'D:/work/parallel',
    featuresTotal: 3, featuresDone: 1, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null,
    sessions: 3, currentSessionId: 'par-head', createdAt: now, updatedAt: now,
    sessionsDetail: [
      { sessionId: 'par-head', role: 'initializer', index: 1, running: false, loaded: true, retiredAt: null, peakRatio: 0.2 },
      { sessionId: 'par-w1', role: 'worker', index: 2, running: true, loaded: true, retiredAt: null, peakRatio: 0.3, parentSessionId: 'par-head' },
      { sessionId: 'par-w2', role: 'worker', index: 3, running: true, loaded: true, retiredAt: null, peakRatio: 0.4, parentSessionId: 'par-head' },
    ],
  }
  const detail = {
    chain,
    features: [
      { id: 'F01', title: '公共基础', passes: true, verify: 'npm test', coverage: 'full', acceptance: ['ok'] },
      { id: 'F02', title: '视频列表接口', passes: false, assignedSessionId: 'par-w1', verify: 'npm run api-test', coverage: 'full', acceptance: ['ok'] },
      { id: 'F03', title: '首页滑动手势', passes: false, assignedSessionId: 'par-w2', verify: 'npm run e2e', coverage: 'full', acceptance: ['ok'] },
    ],
    commands: [],
    sessions: chain.sessionsDetail,
    truthDir: 'D:/work/parallel/.relay/chain-parallel',
    handoff: null,
  }
  const app = boot({ chains: { chains: [chain], capacity: { max: 4, used: 2 } }, detail })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  findButtons(tree, 'rpNavOverview')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  const lane = nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-orch-lane'))
  const parallel = nodesOf(lane).find(node => hasClass(node, 'rp-orch-now') && hasClass(node, 'rp-orch-now-parallel'))
  assert.ok(parallel, 'multiple running tasks get the parallel task block')
  const parallelText = visibleText(parallel)
  assert.ok(parallelText.includes('rpOrchParallelLabel') && parallelText.includes('rpOrchParallelCount'), 'the block names itself as parallel and keeps the count')
  assert.equal(nodesOf(parallel).filter(node => hasClass(node, 'rp-orch-task')).length, 2, 'one task row per parallel worker')
  assert.ok(parallelText.includes('F02') && parallelText.includes('视频列表接口') && parallelText.includes('F03') && parallelText.includes('首页滑动手势'), 'both parallel task ids and titles are visible together')
  const workerNodes = nodesOf(lane).filter(node => hasClass(node, 'rp-orch-node') && node.props?.['data-role'] === 'worker')
  assert.equal(workerNodes.length, 2, 'both workers appear in the execution stage')
  assert.ok(visibleText(workerNodes[0]).includes('par-w1') || visibleText(workerNodes[0]).includes('F02'), 'the first worker node names its own task')
  assert.ok(workerNodes.some(node => visibleText(node).includes('F03')) && workerNodes.some(node => visibleText(node).includes('F02')), 'each parallel worker node carries its own feature id')
}

{
  // Final verification is shown in the acceptance stage, with completed execution and passed review behind it.
  const now = new Date().toISOString()
  const chain = {
    chainId: 'chain-final', status: 'active', mode: 'cluster', title: '最终复验任务', objective: '复验 4 项功能', cwd: 'D:/work/final',
    featuresTotal: 4, featuresDone: 4, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null,
    sessions: 1, currentSessionId: 'final-head', createdAt: now, updatedAt: now, finishing: true,
    finishProgress: { done: 0, total: 4 },
    review: { outcome: 'passed' },
    sessionsDetail: [
      { sessionId: 'final-head', role: 'initializer', index: 1, running: true, loaded: true, retiredAt: null, peakRatio: 0.3 },
    ],
  }
  const detail = {
    chain,
    features: [1, 2, 3, 4].map(id => ({ id: `F0${id}`, title: `功能 ${id}`, passes: true, verify: 'npm test', coverage: 'full', acceptance: ['ok'] })),
    commands: [],
    sessions: chain.sessionsDetail,
    finishProgress: { done: 0, total: 4 },
    truthDir: 'D:/work/final/.relay/chain-final',
    handoff: null,
  }
  const app = boot({ chains: { chains: [chain], capacity: { max: 4, used: 1 } }, detail })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  findButtons(tree, 'rpNavOverview')[0].props.onClick()
  tree = await app.react.settle(panel.component, {})
  const lane = nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-orch-lane'))
  const stage = key => nodesOf(lane).find(node => hasClass(node, `rp-orch-stage-${key}`))
  const gateNode = nodesOf(stage('gate')).find(node => hasClass(node, 'rp-orch-node'))
  assert.ok(gateNode && hasClass(gateNode, 'rp-orch-active'), 'the acceptance stage lights up during final verification')
  assert.ok(visibleText(gateNode).includes('rpOrchVerifying') && visibleText(gateNode).includes('0/4'), 'the acceptance stage shows the final verification progress')
  const reviewNode = nodesOf(stage('review')).find(node => hasClass(node, 'rp-orch-node'))
  assert.ok(reviewNode && hasClass(reviewNode, 'rp-orch-done') && visibleText(reviewNode).includes('rpOrchReviewPassed'), 'a passed review is marked done instead of standby')
  const runNode = nodesOf(stage('run')).find(node => hasClass(node, 'rp-orch-node'))
  assert.ok(runNode && hasClass(runNode, 'rp-orch-done') && visibleText(runNode).includes('rpOrchDone'), 'completed execution is marked done instead of standby')
}

{
  // The dedicated workflow tab lays features out by dependency, lights live states and opens the feature drawer on click.
  const now = new Date().toISOString()
  const chain = {
    chainId: 'chain-wf', status: 'active', mode: 'cluster', title: '工作流画布', objective: '展示依赖与状态', cwd: 'D:/work/wf',
    featuresTotal: 4, featuresDone: 1, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null,
    sessions: 2, currentSessionId: 'wf-head', createdAt: now, updatedAt: now,
    sessionsDetail: [
      { sessionId: 'wf-head', role: 'initializer', index: 1, running: false, loaded: true, retiredAt: null, peakRatio: 0.2 },
      { sessionId: 'wf-worker', role: 'worker', index: 2, running: true, loaded: true, retiredAt: null, peakRatio: 0.3, parentSessionId: 'wf-head' },
    ],
  }
  const detail = {
    chain,
    features: [
      { id: 'F01', title: '搭好基础模型', passes: true, verify: 'npm test', coverage: 'full', acceptance: ['ok'], dependsOn: [] },
      { id: 'F02', title: '接入实时状态推送', passes: false, assignedSessionId: 'wf-worker', verify: 'npm run test:wf', coverage: 'full', acceptance: ['ok'], dependsOn: ['F01'] },
      { id: 'F03', title: '并行整理文档', passes: false, assignedSessionId: null, verify: 'npm run docs', coverage: 'full', acceptance: ['ok'], dependsOn: ['F01'] },
      { id: 'F04', title: '最后做端到端验收', passes: false, assignedSessionId: null, verify: 'npm run e2e', coverage: 'full', acceptance: ['ok'], dependsOn: ['F02'] },
    ],
    commands: [],
    sessions: chain.sessionsDetail,
    truthDir: 'D:/work/wf/.relay/chain-wf',
    handoff: null,
  }
  const app = boot({ chains: { chains: [chain], capacity: { max: 4, used: 1 } }, detail })
  const panel = app.registrations.find(entry => entry.options.name === 'main')
  let tree = await app.react.settle(panel.component, {})
  nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-chain-item')).props.onClick()
  tree = await app.react.settle(panel.component, {})
  const workflowTab = findButtons(tree, 'rpWorkflow')[0]
  assert.ok(workflowTab, 'the chain workspace offers a workflow tab')
  workflowTab.props.onClick()
  tree = await app.react.settle(panel.component, {})
  assert.ok(nodesOf(tree).some(node => hasClass(node, 'rp-wf')), 'the workflow tab renders its canvas')
  const wfNodes = nodesOf(tree).filter(node => hasClass(node, 'rp-wf-node'))
  assert.equal(wfNodes.length, 4, 'every feature is a node on the workflow canvas')
  assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-wf-edge')).length, 3, 'one curved edge per declared dependency')
  const nodeOf = id => wfNodes.find(node => visibleText(node).includes(id))
  const n1 = nodeOf('F01')
  const n2 = nodeOf('F02')
  const n3 = nodeOf('F03')
  const n4 = nodeOf('F04')
  assert.ok(hasClass(n1, 'rp-wf-node-done'), 'a passed feature is a done node')
  assert.ok(hasClass(n2, 'rp-wf-node-run') && visibleText(n2).includes('rpWfRunning'), 'a feature on a running worker is a live node')
  assert.ok(hasClass(n3, 'rp-wf-node-ready'), 'a dependency-ready unassigned feature is queued and ready')
  assert.ok(hasClass(n4, 'rp-wf-node-idle') && visibleText(n4).includes('rpWfBlocked'), 'a feature whose dependency is unfinished waits on it')
  const leftOf = node => parseFloat(node.props.style.left)
  assert.ok(leftOf(n2) > leftOf(n1) && leftOf(n3) > leftOf(n1), 'dependents are placed in a later column than their prerequisite')
  assert.ok(leftOf(n4) > leftOf(n2), 'a chained dependency moves further right')
  assert.ok(hasClass(n4, 'rp-wf-node-dim'), 'unrelated waiting nodes are dimmed while the active path is highlighted')
  assert.ok(!hasClass(n1, 'rp-wf-node-dim'), 'completed prerequisites on the active path stay visible')
  const zoomIn = nodesOf(tree).find(node => node.type === 'button' && node.props?.title === 'rpWfZoomIn')
  assert.ok(zoomIn, 'the canvas offers zoom in')
  zoomIn.props.onClick()
  tree = await app.react.settle(panel.component, {})
  assert.ok(collectText(tree).join('').includes('110%'), 'zooming in updates the displayed scale')
  const liveNode = wfNodes.find(node => hasClass(node, 'rp-wf-node-run'))
  liveNode.props.onClick()
  tree = await app.react.settle(panel.component, {})
  assert.ok(collectText(tree).join('').includes('rpAcceptanceItems') && collectText(tree).join('').includes('接入实时状态推送'), 'clicking a workflow node opens its feature drawer')
}

/* ───────── conversation reminder: native approvals and chain waits, session/inbox jumps, later dismissal, panel visibility ───────── */
{
  const ownText = node => collectText(node).filter(part => part !== node.props?.className).join('')
  // Each boot owns its own apply closure, so approval handlers are captured after that boot.
  const bootWithRemote = (options = {}) => {
    const handlers = new Map()
    const remote = {
      $on: (event, handler) => {
        handlers.set(event, handler)
        return () => { handlers.delete(event) }
      },
    }
    const sessions = { scopeOf: scope => scope?.sessionId ?? null }
    const app = boot({ remote, sessions, ...options })
    return { app, handlers }
  }

  // No pending work: neither the bubble nor the sidebar count shows.
  {
    const { app } = bootWithRemote({ chains: { chains: [] } })
    const bubble = app.registrations.find(entry => entry.options.name === 'shell.overlay')
    const badge = app.registrations.find(entry => entry.options.name === 'sidebar.panellist.trailing')
    assert.equal(await app.react.settle(bubble.component, {}), null, 'no bubble when nothing waits for the human')
    assert.equal(await app.react.settle(badge.component, {}), null, 'no sidebar count when nothing waits for the human')
  }

  // One native approval: authorization title, request reason, session jump, and "later" hiding it.
  {
    const { app, handlers } = bootWithRemote({ chains: { chains: [] } })
    const bubble = app.registrations.find(entry => entry.options.name === 'shell.overlay')
    const approvalHandler = handlers.get('approval/request')
    assert.equal(typeof approvalHandler, 'function', 'the reminder watches native approval requests')
    let resolveFirst
    const first = new Promise(resolve => { resolveFirst = resolve })
    approvalHandler.call({ sessionId: 'worker-1' }, { toolName: 'bash', callId: 'call-1', reason: '需要写入文件' }, () => first)
    let tree = await app.react.settle(bubble.component, {})
    assert.ok(nodesOf(tree).some(node => hasClass(node, 'relay-attn-bubble')), 'a native approval raises the bubble')
    const text = collectText(tree).join('')
    assert.ok(text.includes('relayBubbleApprovalTitle'), 'an approval-only reminder uses the authorization title')
    assert.ok(text.includes('relayBubbleApprovals') && text.includes('需要写入文件'), 'the subtitle breaks down the wait and names the request')
    assert.equal(ownText(nodesOf(tree).find(node => hasClass(node, 'relay-attn-count'))), '1', 'the bubble shows the pending count')
    assert.ok(!findButtons(tree, 'relayBubbleAll').length, 'one approval needs no view-all button')
    findButtons(tree, 'relayBubbleGo')[0].props.onClick()
    assert.equal(app.env.opened, 'worker-1', 'resolve opens the requesting session where the native approval card lives')
    assert.deepEqual(Array.from(app.env.selectedPanels), [], 'opening the session does not switch to the relay panel')
    findButtons(tree, 'relayBubbleLater')[0].props.onClick()
    tree = await app.react.settle(bubble.component, {})
    assert.ok(!nodesOf(tree).some(node => hasClass(node, 'relay-attn-bubble')), 'later hides the approval reminder while the same item is pending')
    resolveFirst()
    await flush()
  }

  // Two native approvals: same count as the sidebar badge, view-all goes to the panel, and settled work leaves no reminder.
  {
    const { app, handlers } = bootWithRemote({ chains: { chains: [] } })
    const bubble = app.registrations.find(entry => entry.options.name === 'shell.overlay')
    const badge = app.registrations.find(entry => entry.options.name === 'sidebar.panellist.trailing')
    const approvalHandler = handlers.get('approval/request')
    let resolveFirst
    let resolveSecond
    const first = new Promise(resolve => { resolveFirst = resolve })
    const second = new Promise(resolve => { resolveSecond = resolve })
    approvalHandler.call({ sessionId: 'worker-1' }, { toolName: 'bash', callId: 'call-1', reason: '需要写入文件' }, () => first)
    approvalHandler.call({ sessionId: 'worker-2' }, { toolName: 'write', callId: 'call-2', reason: '另一个授权' }, () => second)
    const tree = await app.react.settle(bubble.component, {})
    assert.ok(nodesOf(tree).some(node => hasClass(node, 'relay-attn-bubble')), 'pending approvals raise the bubble')
    assert.equal(ownText(nodesOf(tree).find(node => hasClass(node, 'relay-attn-count'))), '2', 'both pending approvals are counted')
    const viewAll = findButtons(tree, 'relayBubbleAll')[0]
    assert.ok(viewAll, 'multiple pending items offer the view-all route to the panel')
    const badgeTree = await app.react.settle(badge.component, {})
    assert.ok(collectText(badgeTree).includes('2'), 'the sidebar badge and the reminder share the same count')
    viewAll.props.onClick()
    assert.deepEqual(Array.from(app.env.selectedPanels), ['relay'], 'view all switches to the relay panel')
    resolveFirst()
    resolveSecond()
    await flush()
  }
  {
    // Approvals that already settled leave no reminder on the first render.
    const { app, handlers } = bootWithRemote({ chains: { chains: [] } })
    const bubble = app.registrations.find(entry => entry.options.name === 'shell.overlay')
    let resolveOne
    const one = new Promise(resolve => { resolveOne = resolve })
    handlers.get('approval/request').call({ sessionId: 'worker-1' }, { toolName: 'bash', callId: 'call-1', reason: '临时授权' }, () => one)
    resolveOne()
    await flush()
    assert.equal(await app.react.settle(bubble.component, {}), null, 'settled approvals leave no reminder')
  }

  // The default fixture chain also has one validation command waiting; with a native approval both counts appear.
  {
    const { app, handlers } = bootWithRemote()
    const bubble = app.registrations.find(entry => entry.options.name === 'shell.overlay')
    let resolveMixed
    const mixed = new Promise(resolve => { resolveMixed = resolve })
    handlers.get('approval/request').call({ sessionId: 'worker-9' }, { toolName: 'bash', callId: 'call-9', reason: '混合事项' }, () => mixed)
    const tree = await app.react.settle(bubble.component, {})
    const text = collectText(tree).join('')
    assert.ok(text.includes('relayBubbleTitle') && !text.includes('relayBubbleApprovalTitle'), 'mixed waits use the generic title')
    assert.ok(text.includes('relayBubbleApprovals') && text.includes('relayBubbleWaits'), 'the subtitle counts both kinds')
    assert.equal(ownText(nodesOf(tree).find(node => hasClass(node, 'relay-attn-count'))), '2')
    assert.equal(findButtons(tree, 'relayBubbleAll').length, 1, 'mixed waits offer view all')
    assert.ok(findButtons(tree, 'relayBubbleGo').length === 1 && findButtons(tree, 'relayBubbleLater').length === 1, 'mixed waits keep resolve and later')
    findButtons(tree, 'relayBubbleGo')[0].props.onClick()
    assert.equal(app.env.opened, 'worker-9', 'resolve prefers the live approval session')
    resolveMixed()
    await flush()
  }
  // A plugin-level wait alone opens the inbox instead of a session, including when the panel mounts later.
  {
    const app = boot()
    const bubble = app.registrations.find(entry => entry.options.name === 'shell.overlay')
    assert.equal(bubble.options.id, 'relay-attention', 'the reminder is registered in shell.overlay')
    let tree = await app.react.settle(bubble.component, {})
    assert.ok(nodesOf(tree).some(node => hasClass(node, 'relay-attn-bubble')), 'a chain wait raises the conversation bubble')
    const text = collectText(tree).join('')
    assert.ok(text.includes('relayBubbleTitle') && text.includes('relayBubbleWaits'), 'the bubble names the chain wait')
    assert.equal(ownText(nodesOf(tree).find(node => hasClass(node, 'relay-attn-count'))), '1', 'the bubble counts one chain wait')
    assert.ok(!findButtons(tree, 'relayBubbleAll').length, 'a plugin-level wait alone has no separate view-all button')
    findButtons(tree, 'relayBubbleGo')[0].props.onClick()
    assert.deepEqual(Array.from(app.env.selectedPanels), ['relay'], 'resolving a plugin-level wait switches to the relay panel')
    assert.equal(app.env.opened, undefined, 'no session is opened for a plugin-level wait')
    const panel = app.registrations.find(entry => entry.options.name === 'main')
    const panelTree = await app.react.settle(panel.component, {})
    assert.ok(nodesOf(panelTree).some(node => hasClass(node, 'rp-page-title') && collectText(node).includes('rpInbox')), 'the panel takes the reminder request and opens the inbox')
    assert.ok(!nodesOf(panelTree).some(node => hasClass(node, 'rp-ov-page')), 'the panel does not stay on the overview after the reminder jumps to the inbox')
    findButtons(tree, 'relayBubbleLater')[0].props.onClick()
    tree = await app.react.settle(bubble.component, {})
    assert.ok(!nodesOf(tree).some(node => hasClass(node, 'relay-attn-bubble')), 'later hides the reminder while the pending set is unchanged')
  }
  // The bubble lives only on conversation pages: shown when no global panel is active, hidden on the relay panel and other global panels.
  const makePanelInfo = activePanelId => {
    const snapshot = { activePanelId }
    return { getSnapshot: () => snapshot, subscribe: () => () => undefined }
  }
  {
    const app = boot({ panelInfo: makePanelInfo(null) })
    const bubble = app.registrations.find(entry => entry.options.name === 'shell.overlay')
    const tree = await app.react.settle(bubble.component, {})
    assert.ok(nodesOf(tree).some(node => hasClass(node, 'relay-attn-bubble')), 'the reminder shows on the conversation page')
  }
  for (const panelId of ['relay', 'plugins']) {
    const app = boot({ panelInfo: makePanelInfo(panelId) })
    const bubble = app.registrations.find(entry => entry.options.name === 'shell.overlay')
    const tree = await app.react.settle(bubble.component, {})
    assert.ok(!nodesOf(tree).some(node => hasClass(node, 'relay-attn-bubble')), `the reminder hides while the ${panelId} panel is open`)
  }
}

/* ───────── review fixes: one attention model for badge, reminder, overview and inbox ───────── */
{
  const bootCaptured = (options = {}) => {
    const handlers = new Map()
    const remote = {
      $on: (event, handler) => {
        handlers.set(event, handler)
        return () => { handlers.delete(event) }
      },
    }
    const sessions = { scopeOf: scope => scope?.sessionId ?? null }
    const app = boot({ remote, sessions, ...options })
    return { app, handlers }
  }
  const emptyDetail = chain => ({ chain, features: [], commands: [], sessions: chain.sessionsDetail ?? [], handoff: null })

  // A head's own model-owned blocker asks nothing of the person: no reminder, no badge, no overview count and no inbox card.
  {
    const chain = {
      chainId: 'chain-model', status: 'active', title: '模型自处', objective: 'go on', cwd: 'D:/demo',
      featuresTotal: 1, featuresDone: 0, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0,
      blocker: { kind: 'decision', who: 'model', action: 'choose the path myself' },
      sessions: 1, currentSessionId: 'session-1',
      sessionsDetail: [{ sessionId: 'session-1', role: 'initializer', index: 0, running: true, loaded: true, retiredAt: null, pressureRatio: 0.1, peakRatio: 0.1 }],
    }
    const app = boot({ chains: { chains: [chain], capacity: { max: 4, used: 1 } }, detail: emptyDetail(chain) })
    const bubble = app.registrations.find(entry => entry.options.name === 'shell.overlay')
    const badge = app.registrations.find(entry => entry.options.name === 'sidebar.panellist.trailing')
    const panel = app.registrations.find(entry => entry.options.name === 'main')
    assert.equal(await app.react.settle(bubble.component, {}), null, 'a model-owned blocker must not raise the reminder')
    assert.equal(await app.react.settle(badge.component, {}), null, 'a model-owned blocker must not raise the sidebar badge')
    let tree = await app.react.settle(panel.component, {})
    assert.equal(visibleText(nodesOf(tree).filter(node => hasClass(node, 'rp-ov-kpi-value'))[3]), '0', 'the overview attention KPI must not count it either')
    findButtons(tree, 'rpInbox')[0].props.onClick()
    tree = await app.react.settle(panel.component, {})
    assert.equal(nodesOf(tree).filter(node => hasClass(node, 'rp-card-title')).length, 0, 'the inbox must stay empty for it')
  }

  // A finished chain is history: stale proposals/coverage/merge counts are ignored everywhere; only its write fault stays as an info card.
  {
    const fault = { whats: ['audit'], count: 1, reason: 'disk full' }
    const chain = {
      chainId: 'chain-done', status: 'done', title: '已结束', objective: '', cwd: 'D:/demo',
      featuresTotal: 1, featuresDone: 1, handoffCount: 1, maxHandoffs: 4, coveragePartial: 1, blocker: null, pausedBy: null,
      verifyProposalsPending: 2, rulingsPendingUserVisible: 1, waitingOn: ['coverage', 'merge'], mergesPending: 1, writeFault: fault,
      sessions: 1, currentSessionId: 'session-1',
      sessionsDetail: [{ sessionId: 'session-1', role: 'initializer', index: 0, running: false, loaded: true, retiredAt: '2026-12-25T00:00:00.000Z', pressureRatio: 0, peakRatio: 0.2 }],
    }
    const detail = {
      chain,
      features: [{ id: 'F001', title: 'pending partial', passes: true, evidence: 'ok', verify: 'npm test', coverage: 'partial', acceptedBy: null }],
      commands: [{ command: 'npm test', approved: false, features: ['F001'] }],
      sessions: chain.sessionsDetail, handoff: null,
      verifyProposals: [{ id: 'F001', command: 'npm x' }],
      rulings: [{ id: 'r1', status: 'pending', userVisible: true }],
      launchPlan: { groups: [{ id: 'G1', title: 'one', features: ['F001'] }], results: [{ id: 'G1', launched: true, worktree: 'D:/w1' }] },
    }
    const app = boot({ chains: { chains: [chain], capacity: { max: 4, used: 0 } }, detail })
    const bubble = app.registrations.find(entry => entry.options.name === 'shell.overlay')
    const badge = app.registrations.find(entry => entry.options.name === 'sidebar.panellist.trailing')
    const panel = app.registrations.find(entry => entry.options.name === 'main')
    assert.equal(await app.react.settle(bubble.component, {}), null, 'stale waits on a finished chain must not raise the reminder')
    assert.equal(await app.react.settle(badge.component, {}), null, 'stale waits on a finished chain must not raise the badge')
    let tree = await app.react.settle(panel.component, {})
    assert.equal(visibleText(nodesOf(tree).filter(node => hasClass(node, 'rp-ov-kpi-value'))[3]), '0', 'overview ignores stale waits on finished chains')
    findButtons(tree, 'rpInbox')[0].props.onClick()
    tree = await app.react.settle(panel.component, {})
    const text = visibleText(tree)
    assert.ok(text.includes('disk full'), 'the write fault still shows as an info card')
    for (const key of ['rpCoverageQuestion', 'rpProposalsQuestion', 'rpMergeQuestion', 'rpRulingsSummary']) {
      assert.ok(!text.includes(key), `a finished chain must not render ${key}`)
    }
  }

  // A native request whose session cannot be resolved is still counted and listed, with no dead session button.
  {
    const { app, handlers } = bootCaptured({ chains: { chains: [] } })
    const bubble = app.registrations.find(entry => entry.options.name === 'shell.overlay')
    const badge = app.registrations.find(entry => entry.options.name === 'sidebar.panellist.trailing')
    const panel = app.registrations.find(entry => entry.options.name === 'main')
    handlers.get('approval/request').call({}, { toolName: 'bash', callId: 'call-null', reason: '后台授权' }, () => new Promise(() => {}))
    let tree = await app.react.settle(bubble.component, {})
    assert.equal(visibleText(nodesOf(tree).find(node => hasClass(node, 'relay-attn-count'))), '1')
    const badgeTree = await app.react.settle(badge.component, {})
    assert.ok(visibleText(badgeTree).includes('1'), 'the badge counts the unresolved-session request too')
    findButtons(tree, 'relayBubbleGo')[0].props.onClick()
    let panelTree = await app.react.settle(panel.component, {})
    panelTree = await app.react.settle(panel.component, {})
    const text = visibleText(panelTree)
    assert.ok(text.includes('后台授权'), 'the inbox lists the request even when its session is unknown')
    assert.equal(nodesOf(panelTree).filter(node => hasClass(node, 'rp-card-title')).length, 1, 'the inbox has exactly one card for the one counted request')
    assert.equal(findButtons(panelTree, 'rpGoSession').length, 0, 'no jump button is offered when there is no session to open')
    assert.ok(!nodesOf(panelTree).some(node => hasClass(node, 'rp-all-done')), 'the reminder no longer leads to an empty inbox')
  }

  // Two finished worktree groups are two merge cards, and the light-poll surfaces count both.
  {
    const features = [
      { id: 'F001', title: 'one', passes: true, evidence: 'ok', verify: 'npm test', coverage: 'full', acceptedBy: null },
      { id: 'F002', title: 'two', passes: true, evidence: 'ok', verify: 'npm test', coverage: 'full', acceptedBy: null },
    ]
    const chain = {
      chainId: 'chain-merge', status: 'active', title: '两组待合并', objective: '', cwd: 'D:/demo', mode: 'cluster',
      featuresTotal: 2, featuresDone: 2, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null, pausedBy: null,
      commandsPending: 0, waitingOn: ['merge'], mergesPending: 2, sessions: 1, currentSessionId: 'session-1',
      sessionsDetail: [{ sessionId: 'session-1', role: 'initializer', index: 0, running: true, loaded: true, retiredAt: null, pressureRatio: 0.1, peakRatio: 0.1 }],
    }
    const detail = {
      chain, features, commands: [], sessions: chain.sessionsDetail, handoff: null,
      launchPlan: {
        groups: [{ id: 'G1', title: 'one', features: ['F001'] }, { id: 'G2', title: 'two', features: ['F002'] }],
        results: [{ id: 'G1', launched: true, worktree: 'D:/w1' }, { id: 'G2', launched: true, worktree: 'D:/w2' }],
      },
    }
    const app = boot({ chains: { chains: [chain], capacity: { max: 4, used: 1 } }, detail })
    const bubble = app.registrations.find(entry => entry.options.name === 'shell.overlay')
    const badge = app.registrations.find(entry => entry.options.name === 'sidebar.panellist.trailing')
    const panel = app.registrations.find(entry => entry.options.name === 'main')
    const bubbleTree = await app.react.settle(bubble.component, {})
    assert.equal(visibleText(nodesOf(bubbleTree).find(node => hasClass(node, 'relay-attn-count'))), '2', 'the reminder counts both merge groups')
    assert.ok(visibleText(await app.react.settle(badge.component, {})).includes('2'), 'the sidebar badge counts both merge groups')
    let tree = await app.react.settle(panel.component, {})
    assert.equal(visibleText(nodesOf(tree).filter(node => hasClass(node, 'rp-ov-kpi-value'))[3]), '2', 'the overview attention KPI counts both merge groups')
    findButtons(tree, 'rpInbox')[0].props.onClick()
    tree = await app.react.settle(panel.component, {})
    assert.equal(findButtons(tree, 'rpMergeNow').length, 2, 'the inbox renders one merge card per pending group')
    assert.equal(findButtons(tree, 'rpGoSession').length, 0)
  }
}

/* ───────── review fixes: complete goal tone, acceptance stamp, unloaded child summary ───────── */
{
  const makeView = (mainlineFeatures, children) => ({
    chain: {
      chainId: 'chain-1', mode: 'relay', status: 'active', title: 'session fixes', objective: '',
      featuresTotal: mainlineFeatures.length, featuresDone: mainlineFeatures.filter(feature => feature.passes === true).length,
      handoffCount: 0, maxHandoffs: 32, blocker: null, conflicts: [], stall: null, jobs: null, pausedBy: null, currentSessionId: 'session-1',
    },
    head: { goal: null, planMode: false, goalHeld: false, goalPausedByRelay: false },
    self: {
      sessionId: 'session-1', role: 'initializer', loaded: true, running: true, pressureRatio: 0.1, peakRatio: 0.1,
      compactions: 0, planMode: false,
      goal: { phase: 'complete', activation: 'disarmed', roundsStarted: 4, maxGoalRounds: 8 },
    },
    parent: null, children, assignedFeatures: [], openFeatures: [], mainlineFeatures,
  })
  const mainlineFeatures = [
    { id: 'F001', title: 'unstamped', passes: true, evidence: 'ok', verify: 'npm test', coverage: 'partial', acceptedBy: 'human', acceptedAt: null },
    { id: 'F002', title: 'stamped', passes: true, evidence: 'ok', verify: 'npm test', coverage: 'partial', acceptedBy: 'review', acceptedAt: '2026-12-25T00:00:00.000Z' },
  ]
  const children = [
    {
      sessionId: 'session-idle', role: 'worker', index: 1, parentSessionId: 'session-1', loaded: true, running: false,
      // P37: its own lines, under the configured 0.5 / 0.7.
      pressureRatio: 0.3, peakRatio: 0.3, wrapupRatio: 0.2, handoffRatio: 0.25, compactions: 0, planMode: false, goal: null,
      features: [], featuresPassed: 0, featureList: [],
    },
    {
      sessionId: 'session-unloaded', role: 'worker', index: 2, parentSessionId: 'session-1', loaded: false, running: false,
      pressureRatio: 0, peakRatio: 0.3, compactions: 0, planMode: false, goal: null,
      features: [], featuresPassed: 0, featureList: [],
    },
  ]
  const app = boot({ sessionView: makeView(mainlineFeatures, children) })
  const tab = app.registrations.find(entry => entry.options.id === 'relay-session')
  const tree = await app.react.settle(tab.component, { sessionId: 'session-1' })

  // Engine/host goal phases end at 'complete', not 'completed'.
  const goalPill = nodesOf(tree).find(node => hasClass(node, 'rp-pill') && visibleText(node).includes('goal_complete'))
  assert.ok(goalPill, 'the completed goal pill renders')
  assert.ok(hasClass(goalPill, 'rp-green'), 'a completed goal uses the green completed tone')

  // An acceptedBy without the acceptance stamp is not accepted by the engine, so the session tab must not paint it as accepted.
  const tags = nodesOf(tree).filter(node => hasClass(node, 'rp-pill')).map(node => ({ node, cls: node.props.className, text: visibleText(node) }))
  const unstamped = tags.find(tag => tag.text.includes('coverage_partial') && !tag.text.includes('acceptedByReview') && !tag.text.includes('acceptedByHuman'))
  assert.ok(unstamped, 'the unstamped partial coverage still shows its coverage tag')
  assert.ok(hasClass(unstamped.node, 'rp-amber') && !unstamped.text.includes('acceptedByHuman'), 'an unstamped acceptedBy is shown as pending, not accepted')
  const reviewTag = tags.find(tag => tag.text.includes('acceptedByReview'))
  assert.ok(reviewTag && hasClass(reviewTag.node, 'rp-blue'), 'a stamped review acceptance keeps its blue accepted tag')

  // Live unloaded children are not idle: the summary counts them separately, matching the card state.
  const summary = nodesOf(tree).find(node => hasClass(node, 'rp-session-downstream-summary'))
  const summaryPills = nodesOf(summary).filter(node => hasClass(node, 'rp-pill')).map(node => visibleText(node))
  assert.ok(summaryPills.some(text => text.includes('state_idle') && text.trim().endsWith('1')), 'one idle child is counted as idle')
  assert.ok(summaryPills.some(text => text.includes('state_unloaded') && text.trim().endsWith('1')), 'the unloaded child has its own summary count')
  assert.ok(!summaryPills.some(text => text.includes('state_idle') && text.includes('2')), 'the unloaded child is not folded into idle')
  const cards = nodesOf(tree).filter(node => node.type === 'article' && hasClass(node, 'rp-session-child'))
  assert.equal(cards.length, 2, 'both live children render')
  assert.ok(visibleText(cards[0]).includes('state_idle') && visibleText(cards[1]).includes('state_unloaded'))
  assert.ok(nodesOf(cards[0]).some(node => hasClass(node, 'rp-ws-bar') && hasClass(node, 'rp-fail')), 'P37: the context bar is judged by the session\'s own lines')
}

/* ───────── new panel: a finished chain triggers the follow-up review by hand ───────── */
{
  const doneChain = (overrides = {}) => ({
    chainId: 'chain-done', status: 'done', title: 'done chain', objective: 'ship it', cwd: 'D:/demo',
    featuresTotal: 1, featuresDone: 1, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null, sessions: 1,
    currentSessionId: 'session-1', createdAt: '2026-12-20T06:00:00.000Z', finishedAt: '2026-12-20T07:00:00.000Z',
    updatedAt: '2026-12-20T07:00:00.000Z', aftercareReady: true, aftercare: null,
    sessionsDetail: [{ sessionId: 'session-1', role: 'initializer', running: false, loaded: true, pressureRatio: 0.2, peakRatio: 0.4 }],
    ...overrides,
  })
  const bootDone = (overrides = {}, more = {}) => {
    const chain = doneChain(overrides)
    const detail = { chain, features: [], commands: [], sessions: chain.sessionsDetail, handoff: null, problems: [], defects: [], ...more }
    const app = boot({ chains: { chains: [chain] }, detail })
    const panel = app.registrations.find(entry => entry.options.name === 'main')
    return { app, panel }
  }
  const openDone = async ({ app, panel }) => {
    let tree = await app.react.settle(panel.component, {})
    let item = nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-chain-item'))
    if (item === undefined) {
      nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-ended-toggle')).props.onClick()
      tree = await app.react.settle(panel.component, {})
      item = nodesOf(tree).find(node => node.type === 'button' && hasClass(node, 'rp-chain-item'))
    }
    item.props.onClick()
    return app.react.settle(panel.component, {})
  }
  {
    const world = bootDone()
    let tree = await openDone(world)
    const run = findButtons(tree, 'rpAftercareRun')[0]
    assert.ok(run, 'a finished chain with aftercare enabled offers the manual follow-up button')
    const deepRun = findButtons(tree, 'rpAftercareDeepRun')[0]
    assert.ok(deepRun, 'a finished chain with aftercare enabled offers the deep code review button')
    run.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    tree = await world.app.react.settle(world.panel.component, {})
    const request = world.app.requests.find(entry => entry.endpoint === 'relay/triggerAftercare')
    assert.ok(request && request.args.chainId === 'chain-done' && request.args.level === 'normal', 'pressing Start follow-up calls relay/triggerAftercare with level normal')
    findButtons(tree, 'rpAftercareDeepRun')[0].props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    await world.app.react.settle(world.panel.component, {})
    const deepRequest = world.app.requests.find(entry => entry.endpoint === 'relay/triggerAftercare' && entry.args.level === 'deep')
    assert.ok(deepRequest && deepRequest.args.chainId === 'chain-done', 'pressing Deep code review calls relay/triggerAftercare with level deep')
    assert.ok(world.app.calls.includes('relay/triggerAftercare'))
  }
  {
    const world = bootDone({ aftercare: { outcome: 'failed', sessionId: 'session-aftercare', attempts: 3, reason: 'no capacity' } })
    const tree = await openDone(world)
    assert.ok(findButtons(tree, 'rpAftercareRetry')[0], 'a failed follow-up offers Retry follow-up')
    assert.equal(findButtons(tree, 'rpAftercareRun').length, 0, 'a failed follow-up does not show the start label again')
  }
  {
    const world = bootDone({ aftercareReady: false })
    const tree = await openDone(world)
    assert.equal(findButtons(tree, 'rpAftercareRun').length, 0, 'no follow-up button while the feature is off')
    assert.equal(findButtons(tree, 'rpAftercareDeepRun').length, 0, 'no deep review button while the feature is off')
  }
  {
    const world = bootDone({ aftercare: { outcome: 'running', sessionId: 'session-aftercare' } })
    const tree = await openDone(world)
    const running = findButtons(tree, 'rpAftercareInProgress')[0]
    assert.ok(running, 'a running follow-up offers to open its session')
    running.props.onClick()
    assert.equal(world.app.env.opened, 'session-aftercare', 'pressing it opens the follow-up session')
  }
  {
    const world = bootDone({ aftercareDeep: { outcome: 'failed', sessionId: 'session-deep', attempts: 3, reason: 'no capacity' } })
    const tree = await openDone(world)
    assert.ok(findButtons(tree, 'rpAftercareDeepRetry')[0], 'a failed deep review offers Retry deep review')
    assert.ok(findButtons(tree, 'rpAftercareRun')[0], 'a failed deep review leaves the normal tier available')
    assert.equal(findButtons(tree, 'rpAftercareDeepRun').length, 0, 'a failed deep review does not show the deep start label again')
  }
  {
    const world = bootDone({ aftercareDeep: { outcome: 'running', sessionId: 'session-deep' } })
    const tree = await openDone(world)
    const deepRunning = findButtons(tree, 'rpAftercareDeepInProgress')[0]
    assert.ok(deepRunning, 'a running deep review offers to open its session')
    deepRunning.props.onClick()
    assert.equal(world.app.env.opened, 'session-deep', 'pressing it opens the deep review session')
  }
  {
    // DSH #8 Q2: the walk through the delivery, from its button to the decision on a finding.
    const world = bootDone()
    const tree = await openDone(world)
    findButtons(tree, 'rpAftercareWalkRun')[0].props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(world.app.requests.filter(entry => entry.endpoint === 'relay/triggerAftercare').map(entry => entry.args.level), ['walk'])
    assert.equal(findButtons(tree, 'walkRegister').length, 0)
    assert.equal(collectText(tree).join('|').includes('walkTitle'), false, 'nothing about a walk before one ended')
  }
  {
    const walk = {
      at: '2026-12-20T08:00:00.000Z', summary: 'one journey is broken', codeMoved: true,
      checked: [{ journey: 'save', how: 'ran', result: 'lost' }], notChecked: [{ journey: 'export', why: 'no time' }],
      findings: [
        { id: 'W1', what: 'saving loses the note', feature: 'F001', kind: 'broken-chain', steps: 'press save', evidence: 'gone', confidence: 'ran' },
        { id: 'W2', what: 'no export', kind: 'no-entry', steps: '', evidence: '', confidence: 'read', decision: { defect: 'D1', by: 'pane', at: '2026-12-20T09:00:00.000Z' } },
        { id: 'W3', what: 'odd colour', kind: 'other', steps: '', evidence: '', confidence: 'read', decision: { defect: null, by: 'pane', at: '2026-12-20T09:00:00.000Z' } },
      ],
    }
    const world = bootDone({ aftercareWalk: { outcome: 'done', sessionId: 'session-walk', modelFallback: 'other/strong' } }, { walk })
    const tree = await openDone(world)
    const text = collectText(tree).join('|')
    for (const said of ['walkTitle', 'one journey is broken', 'walkMoved', 'walkFallback', 'walkKindBroken', 'saving loses the note', 'press save', 'walkRegistered', 'walkDismissed', 'no time']) assert.ok(text.includes(said), said)
    assert.equal(findButtons(tree, 'rpAftercareWalkRun').length + findButtons(tree, 'rpAftercareWalkRetry').length, 0, 'a walk with a result is not started again')
    assert.ok(findButtons(tree, 'rpAftercareWalkOpen')[0])
    assert.equal(findButtons(tree, 'walkRegister').length, 1, 'only the undecided finding has buttons')
    findButtons(tree, 'walkRegister')[0].props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual({ ...world.app.requests.find(entry => entry.endpoint === 'relay/decideWalkFinding').args }, { chainId: 'chain-done', id: 'W1', defect: true, at: walk.at })
  }
  {
    const world = bootDone({ aftercareWalk: { outcome: 'no-result', sessionId: 'session-walk', reason: 'no file' } })
    const tree = await openDone(world)
    assert.ok(findButtons(tree, 'rpAftercareWalkOpen')[0] && findButtons(tree, 'rpAftercareWalkRetry')[0], 'a walk without a result can be read and started again')
    findButtons(tree, 'rpInbox')[0].props.onClick()
    const inbox = await world.app.react.settle(world.panel.component, {})
    const text = collectText(inbox).join('|')
    assert.ok(text.includes('rpWalkAftercareNoResult') && text.includes('rpTagWalkAftercare'), 'the inbox says why, under the walk\'s own name')
  }
  {
    // DSH #9 Q5: the retrospective's conclusion, and a decision on each lesson, with the file's content it was shown beside.
    const done = { outcome: 'done', sessionId: 'session-aftercare', startedAt: '2026-12-20T08:00:00.000Z' }
    const retro = {
      at: '2026-12-20T09:00:00.000Z', summary: 'acceptance was too weak', report: 'D:\\reports\\chain-done.md', skipped: 2,
      defaults: { file: '.relay/defaults.json', seen: 'abc', standingRulings: 'an older rule', planChecks: [] },
      lessons: [
        { id: 'L1', text: 'every page has an entry', put: 'requirement', defects: ['D1'] },
        { id: 'L2', text: 'a stricter prompt', put: 'plugin', defects: [] },
        { id: 'L3', text: 'taken before', put: 'requirement', defects: [], decision: { adopted: true, approved: false, by: 'pane', at: '2026-12-20T08:30:00.000Z' } },
      ],
    }
    const world = bootDone({ aftercare: done }, { retro })
    const tree = await openDone(world)
    const text = collectText(tree).join('|')
    for (const said of ['retroTitle', 'acceptance was too weak', 'chain-done.md', 'an older rule', 'every page has an entry', 'lessonShownOnly', 'lessonAdoptedPill', 'lessonsAdopted', 'lessonsUnapproved', 'retroSkipped']) assert.ok(text.includes(said), said)
    assert.deepEqual([findButtons(tree, 'lessonAdopt').length, findButtons(tree, 'lessonDismiss').length], [1, 1], 'only the undecided lesson for the project has buttons')
    findButtons(tree, 'lessonAdopt')[0].props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual({ ...world.app.requests.find(entry => entry.endpoint === 'relay/decideLesson').args }, { chainId: 'chain-done', id: 'L1', adopt: true, at: retro.at, seen: 'abc' })

    const broken = await openDone(bootDone({ aftercare: done }, { retro: { ...retro, report: null, defaults: { ...retro.defaults, issue: 'not JSON' } } }))
    assert.ok(collectText(broken).join('|').includes('lessonsBroken') && collectText(broken).join('|').includes('retroNoReport'))
    assert.equal(findButtons(broken, 'lessonAdopt')[0].props.disabled, true, 'nothing is adopted into a file that cannot be used')
    const none = collectText(await openDone(bootDone({ aftercare: { ...done, resultIssue: 'no file' } }))).join('|')
    assert.ok(none.includes('retroNone'), 'a retrospective without a result says so on the chain page')
    assert.equal(collectText(await openDone(bootDone({ aftercare: done }))).join('|').includes('retroTitle'), false)
  }
  {
    // DSH #8 Q3: a defect registered after the retrospective offers it again; an older one does not.
    const done = { outcome: 'done', sessionId: 'session-aftercare', startedAt: '2026-12-20T08:00:00.000Z' }
    const later = await openDone(bootDone({ aftercare: done, lastDefectAt: '2026-12-20T09:00:00.000Z' }))
    assert.ok(findButtons(later, 'rpAftercareAgain')[0] && findButtons(later, 'rpAftercareOpen')[0])
    const earlier = await openDone(bootDone({ aftercare: done, lastDefectAt: '2026-12-20T07:30:00.000Z' }))
    assert.equal(findButtons(earlier, 'rpAftercareAgain').length, 0)
  }
}

// F23: the hook stand-in belongs to the boot that created each node, and a hook-order change is an error the
// read-only traversal must not swallow. Without REACT_OWNERS the first check fails after the second boot; without
// the error rethrow the second check's mismatch disappears inside collectText.
{
  const reactA = createFakeReact()
  let setCount
  function Counter() {
    const [count, set] = reactA.useState(0)
    setCount = set
    return reactA.createElement('span', null, `count=${count}`)
  }
  function Root() { return reactA.createElement('section', null, reactA.createElement(Counter, null)) }
  const oldTree = reactA.render(Root, {})
  assert.deepEqual(collectText(oldTree).filter(part => part.startsWith('count=')), ['count=0'])
  const reactB = createFakeReact()
  currentReact = reactB
  setCount(3)
  assert.deepEqual(collectText(oldTree).filter(part => part.startsWith('count=')), ['count=3'], 'a tree from an earlier boot keeps reading its own hook store after a later boot')

  const reactC = createFakeReact()
  let extraHook = false
  function Toggle() {
    reactC.useState(0)
    if (extraHook) reactC.useRef(null)
    return reactC.createElement('div', null)
  }
  const before = reactC.render(Toggle, {})
  assert.equal(collectText(before).length, 0)
  extraHook = true
  assert.throws(() => reactC.render(Toggle, {}), /hook count changed between renders/, 'an intentionally injected hook-order change is caught')
  const reactD = createFakeReact()
  let extraInChild = false
  function ChildToggle() {
    reactD.useState(0)
    if (extraInChild) reactD.useRef(null)
    return reactD.createElement('div', null)
  }
  const childNode = reactD.createElement(ChildToggle, null)
  assert.equal(collectText(childNode).length, 0)
  extraInChild = true
  assert.throws(() => collectText(childNode), /hook count changed between renders/, 'the traversal surfaces a hook-order mismatch instead of swallowing the child')
}

console.log('render check passed: the launch dock still works; the merged task session tab shows the chain header, this session\'s position/context/goal, read-only owned features and sorted downstream children (waiting/running/idle/unloaded/retired) with loading/error/empty/deleted states and session or panel jumps; the new panel shows inbox cards, overview default landing, update placement, the 「做到哪了」 progress grid, feature attention filter and inline acceptance, feature drawer, acceptance gates and confirmation, recycle bin, settings (grouped config, inline validation, credentials, save and discard) and the records directory with separate markdown, rulings, audit and session pages; the animated overview shows overall progress, KPI tiles, the shared background-session pool, live chain cards with session legs, the finished list, an empty state and a missing-capacity fallback; the conversation reminder shows native approvals and plugin-level waits, jumps to the requesting session or inbox, hides on later or non-conversation panels and returns on new work; badge, reminder, overview and inbox share one attention model; goal phases and acceptance stamps render correctly; actions reach the Host with the right arguments')
