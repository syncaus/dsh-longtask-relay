// F43/P36/P37: an inline verify row already in edit mode must lock and leave edit mode when its chain becomes locked;
// the launch dock's post-refusal refresh must bypass an older in-flight shared poll read.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { loadClient } from './client-kit.mjs'

function hookReact() {
  const stores = new Map()
  let current = null
  let cursor = 0
  let queued = []
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, at) => Object.is(value, b[at]))
  const storeFor = component => {
    if (!stores.has(component)) stores.set(component, { cells: [], cleanups: new Map(), dirty: false })
    return stores.get(component)
  }
  const react = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const own = current
      const at = cursor++
      if (own.cells[at] === undefined) own.cells[at] = { value: typeof initial === 'function' ? initial() : initial }
      return [own.cells[at].value, next => {
        const previous = own.cells[at].value
        const value = typeof next === 'function' ? next(previous) : next
        if (Object.is(previous, value)) return
        own.cells[at].value = value
        own.dirty = true
      }]
    },
    useRef(initial) {
      const own = current
      const at = cursor++
      if (own.cells[at] === undefined) own.cells[at] = { value: { current: initial } }
      return own.cells[at].value
    },
    useMemo(make, deps) {
      const own = current
      const at = cursor++
      if (own.cells[at] === undefined || !sameDeps(own.cells[at].deps, deps)) own.cells[at] = { value: make(), deps }
      return own.cells[at].value
    },
    useCallback(fn, deps) { return react.useMemo(() => fn, deps) },
    useEffect(fn, deps) {
      const own = current
      const at = cursor++
      const cell = own.cells[at]
      const next = Array.isArray(deps) ? deps : null
      const changed = cell === undefined || cell.deps === null || next === null || !sameDeps(cell.deps, next)
      if (!changed) return
      own.cells[at] = { deps: next }
      queued.push({ at, fn })
    },
  }
  react.render = (component, props) => {
    const store = storeFor(component)
    current = store
    cursor = 0
    queued = []
    store.dirty = false
    const tree = component(props)
    for (const item of queued) {
      const previous = store.cleanups.get(item.at)
      if (typeof previous === 'function') { store.cleanups.delete(item.at); previous() }
      const cleanup = item.fn()
      if (typeof cleanup === 'function') store.cleanups.set(item.at, cleanup)
    }
    current = null
    return tree
  }
  react.settle = async (component, props) => {
    let tree = react.render(component, props)
    const store = storeFor(component)
    for (let idle = 0, round = 0; idle < 4 && round < 80; round += 1) {
      await new Promise(resolve => setImmediate(resolve))
      if (store.dirty) { tree = react.render(component, props); idle = 0 } else idle += 1
    }
    return tree
  }
  return react
}
function nodesOf(tree, out = []) {
  if (tree === null || tree === undefined || tree === false) return out
  if (Array.isArray(tree)) { for (const child of tree) nodesOf(child, out); return out }
  if (typeof tree !== 'object') return out
  out.push(tree)
  nodesOf(tree.children, out)
  if (tree.props && tree.props.children !== undefined) nodesOf(tree.props.children, out)
  return out
}
const textOf = node => (typeof node === 'string' || typeof node === 'number' ? String(node)
    : Array.isArray(node) ? node.map(textOf).join('')
      : node && typeof node === 'object' ? textOf(node.children ?? node.props?.children) : '')
const buttonWith = (tree, text) => nodesOf(tree).find(node => node.type === 'button' && textOf(node).includes(text))

test('F43 an inline verify row already editing becomes non-editable when the chain locks, and returns to viewing', async () => {
  const react = hookReact()
  let saved = null
  const ctx = { busy: false, act: async (endpoint, args) => { saved = { endpoint, args }; return { ok: true } } }
  const base = { ctx, chainId: 'A', slot: '@full', labelKey: 'verifyFullLabel', value: 'node old.mjs', allowEmpty: false }
  const client = loadClient(['RpVerifySettingRow'], { react, lookup: key => key })
  const Row = client.RpVerifySettingRow
  let tree = react.render(Row, { ...base, disabled: false })
  const edit = nodesOf(tree).find(node => node.type === 'button' && textOf(node) === 'edit')
  assert.ok(edit, 'the unlocked row offers edit')
  edit.props.onClick()
  tree = react.render(Row, { ...base, disabled: false })
  assert.ok(nodesOf(tree).some(node => node.type === 'input'), 'the row is in edit mode')
  // The chain moves to reviewing while the row is editing: the first render already disables all editing controls.
  tree = react.render(Row, { ...base, disabled: true })
  const controls = nodesOf(tree).filter(node => node.type === 'input' || node.type === 'button')
  assert.ok(controls.length >= 3)
  assert.ok(controls.every(node => node.props.disabled === true), 'every editing control is disabled in the locked render')
  tree = react.render(Row, { ...base, disabled: true })
  assert.equal(nodesOf(tree).some(node => node.type === 'input'), false, 'after the lock effect the row leaves edit mode')
  const lockedEdit = nodesOf(tree).find(node => node.type === 'button' && textOf(node) === 'edit')
  assert.equal(lockedEdit.props.disabled, true, 'the edit button stays disabled')
  assert.equal(saved, null, 'no save was sent while locked')
})

test('F52/C RpVerifySettingRow keeps its open draft during transient busy and after a failed save; only the chain lock closes it', async () => {
  const react = hookReact()
  const { RpVerifySettingRow } = loadClient(['RpVerifySettingRow'], { react, lookup: key => key })
  let finishSave
  const ctx = { busy: false, act: () => new Promise(resolve => { finishSave = resolve }) }
  const base = { ctx, chainId: 'A', slot: '@full', labelKey: 'verifyFullLabel', value: 'node old.mjs', disabled: false, locked: false, allowEmpty: false }
  let tree = react.render(RpVerifySettingRow, base)
  nodesOf(tree).find(node => node.type === 'button' && textOf(node) === 'edit').props.onClick()
  tree = react.render(RpVerifySettingRow, base)
  const input = nodesOf(tree).find(node => node.type === 'input')
  input.props.onChange({ target: { value: 'node draft-kept.mjs' } })
  tree = react.render(RpVerifySettingRow, base)
  // Pressing Save turns the chain busy while the host call is pending.
  nodesOf(tree).find(node => node.type === 'button' && textOf(node) === 'save').props.onClick()
  ctx.busy = true
  tree = react.render(RpVerifySettingRow, { ...base, disabled: true })
  const busyInput = nodesOf(tree).find(node => node.type === 'input')
  assert.ok(busyInput, 'transient busy does not close the editor or throw the draft away')
  assert.equal(busyInput.props.value, 'node draft-kept.mjs')
  assert.equal(busyInput.props.disabled, true, 'controls are disabled while the request is pending')
  assert.equal(nodesOf(tree).some(node => node.type === 'button' && textOf(node) === 'cancel' && node.props.disabled === true), true)
  finishSave({ ok: false, failure: 'host rejected' })
  await new Promise(resolve => setTimeout(resolve, 0))
  ctx.busy = false
  tree = react.render(RpVerifySettingRow, { ...base, disabled: false })
  const kept = nodesOf(tree).find(node => node.type === 'input')
  assert.ok(kept, 'a failed save leaves the editor open for correction')
  assert.equal(kept.props.value, 'node draft-kept.mjs', 'the draft survived busy and the failure')
  // The actual chain lock still closes and disables the editor.
  tree = react.render(RpVerifySettingRow, { ...base, locked: true })
  tree = react.render(RpVerifySettingRow, { ...base, locked: true })
  assert.equal(nodesOf(tree).some(node => node.type === 'input'), false)
})

test('F43 the launch-plan-changed refusal refreshes chainDetail and previewCluster with share:false so a stale poll cannot answer', () => {
  const source = readFileSync(new URL('../../client.js', import.meta.url), 'utf8')
  const start = source.indexOf("setActionError(t('launchPlanChanged'))")
  assert.ok(start > 0)
  const block = source.slice(start, source.indexOf('return', start))
  const detail = /rpRead\('relay\/chainDetail', \{ chainId: chain\.chainId \}, \{ share: false \}\)/
  const preview = /rpRead\('relay\/previewCluster', \{ chainId: chain\.chainId \}, \{ share: false \}\)/
  assert.match(block, detail)
  assert.match(block, preview)
  assert.equal((block.match(/share: false/g) ?? []).length, 2)
})

test('F48 ClusterLaunchDock ignores a previous session launch refusal after sessionId switches on the same instance', async () => {
  const react = hookReact()
  const pause = () => new Promise(resolve => setImmediate(resolve))
  const flush = async (rounds = 12) => { for (let index = 0; index < rounds; index += 1) await pause() }
  const chainA = { chainId: 'A', status: 'planning', title: 'task A', launchPending: true, currentSessionId: 's1', mode: 'cluster', featuresTotal: 1, featuresDone: 0, handoffCount: 0, maxHandoffs: 32, blocker: null, sessions: 1 }
  const chainB = { chainId: 'B', status: 'planning', title: 'task B', launchPending: true, currentSessionId: 's2', mode: 'cluster', featuresTotal: 1, featuresDone: 0, handoffCount: 0, maxHandoffs: 32, blocker: null, sessions: 1 }
  const groupsA = [{ id: 'G1', title: 'group A', features: ['FA'], isolation: 'shared' }]
  const groupsB = [{ id: 'G1', title: 'group B', features: ['FB'], isolation: 'shared' }]
  let resolveLaunch
  const launchPromise = new Promise(resolve => { resolveLaunch = resolve })
  const calls = []
  const rpc = (endpoint, args = {}) => {
    calls.push({ endpoint, args: JSON.parse(JSON.stringify(args ?? {})) })
    if (endpoint === 'relay/sessionView') {
      const chain = args?.sessionId === 's2' || args?.sessionId === 's2' ? chainB : chainA
      return Promise.resolve({ ok: true, value: { chain, head: { goal: null, planMode: false, goalHeld: false, goalPausedByRelay: false }, self: null, parent: null, children: [], assignedFeatures: [] } })
    }
    if (endpoint === 'relay/chainDetail') {
      const chain = args?.chainId === 'B' ? chainB : chainA
      const groups = args?.chainId === 'B' ? groupsB : groupsA
      return Promise.resolve({ ok: true, value: { chain: { ...chain, launchPlan: { groups } }, launchPlan: { groups }, features: [], sessions: [], commands: [], handoff: null } })
    }
    if (endpoint === 'relay/previewCluster') return Promise.resolve({ ok: true, value: { issues: [], conflicts: [], waiting: [] } })
    if (endpoint === 'relay/launchCluster') return launchPromise
    return Promise.resolve({ ok: true, value: {} })
  }
  const { ClusterLaunchDock } = loadClient(['ClusterLaunchDock'], { rpc, react, lookup: key => key, globals: { setInterval: () => 1, clearInterval: () => undefined, setTimeout, clearTimeout } })
  const propsA = { sessionId: 's1', session: { sessionId: 's1' } }
  const propsB = { sessionId: 's2', session: { sessionId: 's2' } }
  let tree = await react.settle(ClusterLaunchDock, propsA)
  assert.ok(textOf(tree).includes('group A'), `the first session dock shows its groups: ${textOf(tree)}`)
  buttonWith(tree, 'launchGo').props.onClick()
  tree = await react.settle(ClusterLaunchDock, propsA)
  buttonWith(tree, 'launchConfirm').props.onClick()
  await flush(4)
  assert.equal(calls.filter(call => call.endpoint === 'relay/launchCluster').length, 1, 'the first session launch request is in flight')
  // The same component instance is reused for another session while the first launch is still pending.
  tree = await react.settle(ClusterLaunchDock, propsB)
  assert.ok(textOf(tree).includes('group B'), `the second session dock shows its own groups: ${textOf(tree)}`)
  assert.equal(textOf(tree).includes('group A'), false)
  const callsAtSwitch = calls.length
  resolveLaunch({ ok: false, error: { code: 'invalid', message: 'the launch plan of A changed since it was shown; look again before deciding', details: { source: 'longtask-relay' } } })
  await flush(20)
  tree = await react.settle(ClusterLaunchDock, propsB)
  const after = textOf(tree)
  assert.ok(after.includes('group B'), `the new session dock still shows its own plan: ${after}`)
  assert.equal(after.includes('group A'), false, 'the old session refusal did not overwrite the new detail')
  assert.equal(after.includes('launchPlanChanged'), false, 'the old refusal error is not shown on the new session')
  const lateCalls = calls.slice(callsAtSwitch)
  assert.equal(lateCalls.some(call => call.endpoint === 'relay/chainDetail' && call.args?.chainId === 'A'), false, 'no old-session detail refresh was requested')
  assert.equal(lateCalls.some(call => call.endpoint === 'relay/previewCluster' && call.args?.chainId === 'A'), false, 'no old-session preview refresh was requested')
})
