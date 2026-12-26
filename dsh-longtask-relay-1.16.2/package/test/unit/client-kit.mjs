// Load client.js outside a browser, as test/client-boot.mjs does, and hand the unit tests the panel functions they
// check. The bundle keeps them in its closure: one line exposing them is put into its source before it runs.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))

/**
 * @param {string[]} names - functions declared beside `RelayNavCount` in client.js.
 * @param {{ rpc?: (endpoint: string, args: object) => Promise<object>, lookup?: (key: string) => string|undefined }} [options] - what the
 *   Host's `/api` answers (default: no chains); lookup: the Host locale (default: the key itself; `() => undefined` shows
 *   the panel's own Chinese strings); globals: more names the bundle sees (a fake `document`, timers); react: a React
 *   stand-in that keeps hook state (u08 renders the whole page with one), instead of the stateless default.
 * @returns {Record<string, Function>} them, from one boot of the bundle.
 */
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

export function loadClient(names, { rpc, lookup = key => key, globals = {}, react: fakeReact } = {}) {
  const source = readFileSync(join(here, '..', '..', 'client.js'), 'utf8')
  const anchor = '        function RelayNavCount('
  if (source.split(anchor).length !== 2) throw new Error('client.js: RelayNavCount not found once')
  const exposed = source.replace(anchor, `        globalThis.__relayClient = { ${names.join(', ')} }\n${anchor}`)
  const react = fakeReact ?? {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: 'Fragment',
    useCallback: fn => fn,
    useEffect: () => undefined,
    useMemo: fn => fn(),
    useRef: initial => ({ current: initial }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => undefined],
  }
  const context = {
    connection: { rpc: { call: (_path, endpoint, payload) => (rpc === undefined ? Promise.resolve({ ok: true, value: { chains: [] } }) : rpc(endpoint, payload?.args)) } },
    slots: { inject: (_owner, factory) => factory(), register: () => () => undefined },
    locale: { register: () => undefined, bind: () => lookup },
    effect: (fn) => { fn() },
    layout: { selectPanel: () => undefined },
    get: () => undefined,
  }
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: ({ factory }) => {
          const icons = dshIcons(react)
          const plugin = factory((name) => {
            if (name === 'react') return react
            if (name === '@deepseek-ai/dsh-client-ui-primitives/client') return icons
            throw new Error(`unexpected require(${name})`)
          })
          plugin.apply(context)
        },
      },
      confirm: () => false,
    },
    console, setInterval, clearInterval, setTimeout, clearTimeout,
    ...globals,
  }
  vm.createContext(sandbox)
  vm.runInContext(exposed, sandbox, { filename: 'client.js' })
  if (sandbox.__relayClient === undefined) throw new Error('client.js did not reach the exposed functions')
  return sandbox.__relayClient
}

/**
 * The plugin client.js defines, not applied: a test applies it to a context of its own (U07c L20 applies it, disposes
 * the effects, and applies it again on the same Host services, as disabling and re-enabling without a page reload does).
 * @param {{ expose?: string[], globals?: Record<string, unknown> }} [options] - expose: names declared beside
 *   `RelayNavCount`, put on `exposed()` by the newest apply; globals: more names the bundle sees.
 * @returns {{ plugin: { inject: string[], apply: (ctx: object) => void }, exposed: () => Record<string, unknown> }}
 */
export function loadPlugin({ expose = [], globals = {} } = {}) {
  const anchor = '        function RelayNavCount('
  const source = readFileSync(join(here, '..', '..', 'client.js'), 'utf8').replace(anchor, `        globalThis.__relayClient = { ${expose.join(', ')} }
${anchor}`)
  let plugin
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: 'Fragment',
    useCallback: fn => fn,
    useEffect: () => undefined,
    useMemo: fn => fn(),
    useRef: initial => ({ current: initial }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => undefined],
  }
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: ({ factory }) => {
          const icons = dshIcons(react)
          plugin = factory((name) => {
            if (name === 'react') return react
            if (name === '@deepseek-ai/dsh-client-ui-primitives/client') return icons
            throw new Error(`unexpected require(${name})`)
          })
        },
      },
      confirm: () => false,
    },
    console, setInterval, clearInterval, setTimeout, clearTimeout,
    ...globals,
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  if (plugin === undefined) throw new Error('client.js did not define a plugin')
  return { plugin, exposed: () => sandbox.__relayClient }
}
