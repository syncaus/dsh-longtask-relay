// F25: a clipboard promise that resolves after CopyButton / RpCopyPath unmounted neither sets state nor schedules a
// fresh reset timer; normal mounted copying and reset still work.
import assert from 'node:assert/strict'
import test from 'node:test'
import { loadClient } from './client-kit.mjs'

const flush = async (rounds = 6) => { for (let index = 0; index < rounds; index += 1) await new Promise(resolve => setImmediate(resolve)) }

function hookReact() {
  const stores = new Map()
  let current = null
  let cursor = 0
  let queued = []
  let stateSets = 0
  const react = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const index = cursor++
      const own = current
      if (own.cells[index] === undefined) own.cells[index] = { value: typeof initial === 'function' ? initial() : initial }
      return [own.cells[index].value, (next) => { stateSets += 1; own.cells[index].value = typeof next === 'function' ? next(own.cells[index].value) : next }]
    },
    useRef(initial) {
      const index = cursor++
      const own = current
      if (own.cells[index] === undefined) own.cells[index] = { value: { current: initial } }
      return own.cells[index].value
    },
    useCallback(fn) { cursor++; return fn },
    useMemo(make) { cursor++; return make() },
    useEffect(fn, deps) {
      const index = cursor++
      const own = current
      const previous = own.cells[index]
      const next = Array.isArray(deps) ? deps : null
      const changed = previous === undefined || previous.deps === null || next === null || previous.deps.length !== next.length || previous.deps.some((value, at) => value !== next[at])
      own.cells[index] = { deps: next }
      if (changed) queued.push(fn)
    },
  }
  const mount = (component, props = {}) => {
    if (!stores.has(component)) stores.set(component, { cells: [], cleanups: [] })
    current = stores.get(component)
    cursor = 0
    queued = []
    const tree = component(props)
    for (const effect of queued) {
      const cleanup = effect()
      if (typeof cleanup === 'function') current.cleanups.push(cleanup)
    }
    return tree
  }
  const rerender = (component, props = {}) => {
    current = stores.get(component)
    cursor = 0
    queued = []
    const tree = component(props)
    for (const effect of queued) {
      const cleanup = effect()
      if (typeof cleanup === 'function') current.cleanups.push(cleanup)
    }
    return tree
  }
  const unmount = (component) => {
    const store = stores.get(component)
    if (store === undefined) return
    for (const cleanup of store.cleanups.splice(0)) cleanup()
  }
  return { react, mount, rerender, unmount, stateSets: () => stateSets, valueOf: (component, index) => stores.get(component)?.cells[index]?.value }
}

test('F25 CopyButton and RpCopyPath: clipboard resolving after unmount does not set state or schedule a timer', async () => {
  let nextTimer = 0
  const timers = new Map()
  const setTimeoutFake = (fn, ms) => { nextTimer += 1; timers.set(nextTimer, { fn, ms }); return nextTimer }
  const clearTimeoutFake = (id) => { timers.delete(id) }
  const hooks = hookReact()
  let resolveClipboard
  const clipboard = () => new Promise(resolve => { resolveClipboard = resolve })
  const { CopyButton, RpCopyPath } = loadClient(['CopyButton', 'RpCopyPath'], {
    react: hooks.react,
    lookup: () => undefined,
    globals: { setTimeout: setTimeoutFake, clearTimeout: clearTimeoutFake, navigator: { clipboard: { writeText: clipboard } } },
  })

  for (const [component, props] of [[CopyButton, { text: 'D:/a', children: 'copy' }], [RpCopyPath, { text: 'D:/a/.relay' }]]) {
    const tree = hooks.mount(component, props)
    const before = hooks.stateSets()
    tree.props.onClick()
    hooks.unmount(component)
    resolveClipboard()
    await flush()
    assert.equal(hooks.stateSets(), before, `${component.name}: setState is not called after unmount`)
    assert.equal(timers.size, 0, `${component.name}: no reset timer is scheduled after unmount`)
  }
})

test('F25 mounted CopyButton/RpCopyPath still copy, set copied, reset after 1600 ms and clear on unmount', async () => {
  let nextTimer = 0
  const timers = new Map()
  const setTimeoutFake = (fn, ms) => { nextTimer += 1; timers.set(nextTimer, { fn, ms }); return nextTimer }
  const clearTimeoutFake = (id) => { timers.delete(id) }
  const hooks = hookReact()
  const { CopyButton, RpCopyPath } = loadClient(['CopyButton', 'RpCopyPath'], {
    react: hooks.react,
    lookup: key => key,
    globals: { setTimeout: setTimeoutFake, clearTimeout: clearTimeoutFake, navigator: { clipboard: { writeText: () => Promise.resolve() } } },
  })
  for (const [component, props] of [[CopyButton, { text: 'D:/a', children: 'copy' }], [RpCopyPath, { text: 'D:/a/.relay' }]]) {
    const tree = hooks.mount(component, props)
    tree.props.onClick()
    await flush(3)
    assert.equal(timers.size, 1, `${component.name}: schedules one reset timer`)
    assert.equal(hooks.valueOf(component, 0), true, `${component.name}: copied state turns true`)
    const [timerId, reset] = [...timers.entries()][0]
    assert.equal(reset.ms, 1600)
    timers.delete(timerId)
    reset.fn()
    assert.equal(timers.size, 0, `${component.name}: reset timer clears its ref when it fires`)
    assert.equal(hooks.valueOf(component, 0), false, `${component.name}: copied resets to false`)
    // Copy again, then unmount: the pending timer is cleared.
    tree.props.onClick()
    await flush(3)
    assert.equal(timers.size, 1)
    hooks.unmount(component)
    assert.equal(timers.size, 0, `${component.name}: unmount clears the pending reset timer`)
  }
})
