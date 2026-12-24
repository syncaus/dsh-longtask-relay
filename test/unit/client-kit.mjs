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
 *   the panel's own Chinese strings); globals: more names the bundle sees (a fake `document`, timers).
 * @returns {Record<string, Function>} them, from one boot of the bundle.
 */
export function loadClient(names, { rpc, lookup = key => key, globals = {} } = {}) {
  const source = readFileSync(join(here, '..', '..', 'client.js'), 'utf8')
  const anchor = '        function RelayNavCount('
  if (source.split(anchor).length !== 2) throw new Error('client.js: RelayNavCount not found once')
  const exposed = source.replace(anchor, `        globalThis.__relayClient = { ${names.join(', ')} }\n${anchor}`)
  const react = {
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
    layout: { selectPanel: () => undefined },
    get: () => undefined,
  }
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: ({ factory }) => {
          const plugin = factory((name) => {
            if (name === 'react') return react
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
