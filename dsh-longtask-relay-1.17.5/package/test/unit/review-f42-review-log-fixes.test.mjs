// F42: runtime-log review follow-ups: aftercare sweep of historical done chains is documented; notifyCommand hints
// cover substring/replacement forms; askPush resolves unknown when the guarded git starter throws synchronously; Feishu
// WSClient synchronous onReady/onError inside the constructor neither throws nor loses the error.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { askPush } from '../../lib/push-state.js'
import { createFeishu } from '../../lib/feishu.js'

const packageFile = name => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8')
const flush = () => new Promise(resolve => setTimeout(resolve, 10))

test('F42 README and DETAIL document that enabling aftercare sweeps historical done chains without an aftercare record', () => {
  const readme = packageFile('README.md')
  const detail = packageFile('docs/DETAIL.md')
  assert.match(readme, /启动和周期扫描时还会补触发历史链/)
  assert.match(readme, /开启 aftercare 之前就已结束的旧链/)
  assert.match(readme, /不会重复触发/)
  assert.match(detail, /把 `done` 且还没有任何 aftercare 记录的历史链/)
  assert.match(detail, /启用 aftercare 之前就结束的旧链/)
})

test('F42 notifyCommand settings hints name substring and replacement forms in both languages', () => {
  const source = packageFile('client.js')
  const at = source.indexOf("{ key: 'notifyCommand'")
  const hint = source.slice(at, source.indexOf('} },', at))
  assert.ok(hint.includes('%RELAY_NOTICE_TEXT:~0,120%'), 'Chinese/English hint names the substring form')
  assert.ok(hint.includes('%RELAY_NOTICE_TEXT:a=b%'), 'hint names the replacement form')
  assert.match(hint, /子串写法/)
  assert.match(hint, /substring forms/)
  assert.match(hint, /替换写法/)
  assert.match(hint, /replacement forms/)
  assert.match(hint, /脚本里读/)
})

test('F42 askPush returns the unknown state instead of rejecting when the git starter throws synchronously', async () => {
  const state = await askPush('D:/not-a-real-repo', {
    timeoutMs: 1000,
    start: () => { throw new Error('relay git guard: cannot resolve the included config path') },
  })
  assert.deepEqual(state, { branch: null, upstream: null, ahead: null, behind: null, unknown: true })
})

const FEISHU_CONFIG = { feishuEnabled: true, feishuAppId: 'cli_0123456789abcdef', feishuAppSecret: 'secret_test', feishuChatId: 'oc_test', feishuApprovers: 'ou_owner' }
function feishuWith(sdk) {
  const notes = { infos: [], warns: [], audits: [] }
  const bridge = createFeishu({
    config: () => ({ ...FEISHU_CONFIG }),
    host: 'host-test',
    current: () => undefined,
    scanned: () => true,
    act: async () => '已处理',
    audit: event => notes.audits.push(event),
    warn: message => notes.warns.push(message),
    info: message => notes.infos.push(message),
    loadSdk: async () => sdk,
  })
  return { bridge, notes }
}
const baseSdk = WSClient => ({
  Client: class { constructor() { this.im = { message: { create: async () => ({ data: { message_id: 'om' } }), patch: async () => ({ data: {} }) }, chat: { list: async () => ({ data: { items: [] } }) } } } },
  EventDispatcher: class { register() { return this } },
  WSClient,
})

test('F42 a WSClient that fires onReady synchronously in its constructor does not throw and the bridge becomes ready', async () => {
  const sdk = baseSdk(class {
    constructor(options) { this.options = options; options.onReady?.() }
    start() { return Promise.resolve() }
    close() {}
    getConnectionStatus() { return { state: 'connected' } }
  })
  const { bridge, notes } = feishuWith(sdk)
  try {
    await bridge.sync()
    await flush()
    assert.equal(bridge.ready(), true)
    assert.equal(bridge.state().connected, true)
    assert.equal(notes.warns.some(line => /could not initialize/.test(line)), false, notes.warns.join('\n'))
  } finally {
    bridge.close()
  }
})

test('F42 a WSClient that fires onError synchronously in its constructor is handled as a connection failure, not a TypeError', async () => {
  const sdk = baseSdk(class {
    constructor(options) { this.options = options; options.onError?.(new Error('socket refused during constructor')) }
    start() { return Promise.resolve() }
    close() {}
    getConnectionStatus() { return { state: 'failed' } }
  })
  const { bridge, notes } = feishuWith(sdk)
  try {
    await bridge.sync()
    await flush()
    assert.equal(bridge.state().connected, false)
    assert.equal(bridge.ready(), false)
    const said = [...notes.warns, ...notes.audits.map(entry => JSON.stringify(entry))].join('\n')
    assert.match(said, /socket refused during constructor|could not initialize/)
    assert.doesNotMatch(said, /TypeError|Cannot set properties of null|Cannot read properties of null/)
  } finally {
    bridge.close()
  }
})

test('F42 Feishu clears a stale connection error when the rebuilt connection is ready or a test card succeeds', async () => {
  let attempts = 0
  const sdk = baseSdk(class {
    constructor(options) { this.options = options }
    start() { return Promise.resolve() }
    close() {}
    getConnectionStatus() { return { state: 'connected' } }
  })
  sdk.Client = class {
    constructor() {
      this.im = { message: { create: async () => { attempts += 1; if (attempts === 1) throw new Error('temporary send failure'); return { data: { message_id: 'om' } } }, patch: async () => ({ data: {} }) }, chat: { list: async () => ({ data: { items: [] } }) } }
    }
  }
  const { bridge } = feishuWith(sdk)
  try {
    await bridge.sync()
    await flush()
    assert.equal(bridge.ready(), true)
    assert.equal(await bridge.send({ key: 'k', kind: 'notice', chainId: 'A', title: 't', text: 'x' }, 'title'), null)
    assert.match(String(bridge.state().error), /temporary send failure/)
    const tested = await bridge.sendTest()
    assert.equal(tested.ok, true, tested.message)
    assert.equal(bridge.state().error, null, 'a successful test card clears the old connection/card error')
  } finally {
    bridge.close()
  }

  const originalNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  try {
    const states = ['connecting', 'connected']
    const rebuildSdk = baseSdk(class {
      constructor(options) { this.options = options; this.state = states.shift() ?? 'connected' }
      start() { return Promise.resolve() }
      close() {}
      getConnectionStatus() { return { state: this.state } }
    })
    const rebuilt = feishuWith(rebuildSdk)
    try {
      await rebuilt.bridge.sync()
      await flush()
      assert.equal(rebuilt.bridge.ready(), false)
      now += 31_000
      await rebuilt.bridge.sync()
      await flush()
      assert.equal(rebuilt.bridge.ready(), true)
      assert.equal(rebuilt.bridge.state().error, null, 'the rebuilt connected link no longer reports the stale failure')
      assert.match(rebuilt.notes.warns.join('\n'), /rebuilding/, 'the stale failure was warned before the rebuild')
    } finally {
      rebuilt.bridge.close()
    }
  } finally {
    Date.now = originalNow
  }
})
