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
