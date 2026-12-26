/**
 * Boot-check the browser bundle outside a browser.
 *
 * Executes client.js with a stub `window.__ModuleLoader__`, a stub `require`,
 * and a stub client context. Two rounds run:
 *
 * 1. Cordis-like context: reading a service that was never injected throws.
 *    This is the real failure mode that took the whole plugin down once
 *    (`ctx.remote` instead of `ctx.get('remote')`), so apply() must survive it.
 * 2. A context exposing a stub `uiSession` service, asserting the panel
 *    subscribes to its pending approvals and questions.
 *
 * This catches factory/apply failures; it cannot prove how the panel renders.
 *
 * Run with: node test/client-boot.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client.js'), 'utf8')
const manifest = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'))
assert.ok(source.includes(`const PLUGIN_VERSION = '${manifest.version}'`), 'the client fallback version must match package.json')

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

/**
 * Run the bundle once against a stub context.
 * @param {{ remote?: object }} options - services `ctx.get` should answer.
 * @returns {{ registrations: object[], injected: string[], locales: string[], onCalls: object[] }}
 */
function boot(options = {}) {
  const registrations = []
  const injected = []
  const locales = []
  const onCalls = []

  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useCallback: fn => fn,
    useEffect: () => undefined,
    useRef: initial => ({ current: initial }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => undefined],
  }

  const context = {
    connection: {
      rpc: {
        call: () => Promise.resolve({ ok: true, value: { chains: [] } }),
      },
    },
    slots: {
      inject: (owner, factory) => {
        injected.push(owner)
        return factory()
      },
      register: (registration, component) => {
        registrations.push({ options: registration, component })
        return () => undefined
      },
    },
    locale: {
      register: (namespace) => { locales.push(namespace) },
      bind: () => (key) => key,
    },
    layout: {
      selectPanel: () => undefined,
    },
    get: (name) => (name === 'remote' ? options.remote : undefined),
    effect: (fn) => { fn() },
    // A Cordis inject scope runs only once every named service is there (U07c: uiSession for the decision list).
    inject: (names, callback) => {
      if (names.every(name => options[name] !== undefined)) callback({ ...options, effect: (fn) => { fn() } })
    },
  }

  // Cordis throws on a service read the plugin never injected.
  Object.defineProperty(context, 'remote', {
    get() { throw new Error('cannot read "remote": it is not injected') },
  })

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: ({ id, factory }) => {
          const icons = dshIcons(react)
          const plugin = factory(name => {
            if (name === 'react') return react
            if (name === '@deepseek-ai/dsh-client-ui-primitives/client') return icons
            throw new Error(`unexpected require(${name})`)
          })
          assert.equal(typeof plugin.apply, 'function', 'plugin exports no apply')
          assert.ok(Array.isArray(plugin.inject), 'plugin exports no inject list')
          plugin.apply(context)
          sandbox.loaded = { id, plugin }
        },
      },
      confirm: () => false,
    },
    console,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
  }

  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  assert.ok(sandbox.loaded, 'the bundle never registered a factory')
  assert.equal(sandbox.loaded.id, 'dsh-longtask-relay')
  return { registrations, injected, locales, onCalls }
}

// Round 1: the strict context. apply() must complete without touching `remote`.
const strict = boot()
assert.deepEqual(
  strict.injected.sort(),
  ['conversation.input.dock', 'conversation.input.dock', 'conversation.view', 'main', 'plugins.bundle.config', 'plugins.detail.actions', 'shell.overlay', 'sidebar.panellist', 'sidebar.panellist.trailing'],
)
assert.equal(strict.registrations.length, 9, 'expected nine slot registrations')
const names = strict.registrations.map(entry => entry.options.name).sort()
assert.deepEqual(names, ['conversation.input.dock', 'conversation.input.dock', 'conversation.view', 'main', 'plugins.bundle.config', 'plugins.detail.actions', 'shell.overlay', 'sidebar.panellist', 'sidebar.panellist.trailing'])
assert.equal(strict.registrations.find(entry => entry.options.name === 'sidebar.panellist.trailing').options.id, 'relay')
assert.equal(strict.registrations.find(entry => entry.options.name === 'main').options.key, 'relay')
assert.equal(strict.registrations.find(entry => entry.options.name === 'sidebar.panellist').options.id, 'relay')
assert.equal(strict.registrations.find(entry => entry.options.name === 'conversation.input.dock').options.id, 'relay-launch')
assert.equal(strict.registrations.find(entry => entry.options.name === 'conversation.input.dock').options.locale, 'relay')
// The relay status strip must sort above the built-in goal bar (`order: 10` in
// dsh-client-ui-goal) and queue dock (`order: 20` in dsh-client-ui-conversation),
// so an active goal or queued prompt never pushes it below.
const statusRegistration = strict.registrations.find(entry => entry.options.id === 'relay-status')
assert.ok(statusRegistration, 'relay-status must be registered')
assert.ok(statusRegistration.options.order < 10, 'relay-status must sit above the goal bar (order 10) and queue dock (order 20)')
assert.equal(strict.registrations.find(entry => entry.options.name === 'plugins.bundle.config').options.key, 'dsh-longtask-relay')
assert.equal(strict.registrations.find(entry => entry.options.name === 'plugins.detail.actions').options.locale, 'relay')
assert.equal(strict.registrations.find(entry => entry.options.name === 'plugins.detail.actions').options.id, 'relay-update')
const overlayRegistration = strict.registrations.find(entry => entry.options.name === 'shell.overlay')
assert.ok(overlayRegistration, 'relay-attention bubble must register in shell.overlay')
assert.equal(overlayRegistration.options.id, 'relay-attention')
assert.equal(overlayRegistration.options.locale, 'relay')
const viewIds = strict.registrations
  .filter(entry => entry.options.name === 'conversation.view')
  .map(entry => entry.options.id)
  .sort()
assert.deepEqual(viewIds, ['relay-session'], 'the two old session tabs are merged into one task tab')
for (const entry of strict.registrations.filter(item => item.options.name === 'conversation.view')) {
  assert.equal(typeof entry.options.label, 'function', 'a view tab needs a label function')
}
assert.equal(strict.locales[0], 'relay')

// Round 2: a context with the host's uiSession, so the decision list must subscribe to its pending interactions
// (U07c L20: read uiSession.pendingInteractions instead of intercepting the request events).
const watched = []
const withSession = boot({
  uiSession: {
    pendingInteractions: {
      getSnapshot: () => new Map(),
      subscribe: (listener) => {
        assert.equal(typeof listener, 'function', 'the pending-interactions listener must be a function')
        watched.push(listener)
        return () => undefined
      },
    },
  },
})
assert.equal(withSession.registrations.length, 9, 'a live uiSession must not change the registrations')
assert.equal(watched.length, 1, 'the panel subscribes to uiSession.pendingInteractions once')

console.log('client boot check passed: 9 slots registered (1 session tab, 2 composer docks, 1 detail action, 1 sidebar count, 1 shell overlay reminder), locale namespace registered, pending interactions watched')
