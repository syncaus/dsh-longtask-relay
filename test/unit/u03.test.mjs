// U03: settings. Each case is named after the source item it proves (M26, L16, X10 of .relay/sets/review-1.15.0.md).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import * as plugin from '../../index.js'
import { DEFAULT_CONFIG, VOLATILE_KEYS } from '../../lib/config.js'

const BASE = { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false }
/** What cosmokit's updateVolatile does: the Loader writes a committed value into the running plugin's reference. */
const WRITE = Symbol.for('cosmokit.volatile.write')

/**
 * The plugin on the fake host, its config parsed by its own Config as the Loader does, and a stand-in for the Loader's
 * volatile commit: the new raw config is parsed again and every changed volatile value is written into the references
 * the running plugin holds, then `loader/volatile-update` names their paths (cordis-plugin-loader Entry._commitVolatile).
 */
function hotHost(t, raw, services = {}) {
  let applied = 0
  const counted = { ...plugin, apply: (ctx, config) => { applied += 1; return plugin.apply(ctx, config) } }
  const config = plugin.Config({ ...BASE, ...raw })
  const host = createHost({ plugin: counted, config, services })
  t.after(() => host.dispose())
  const commit = (next) => {
    const candidate = plugin.Config({ ...BASE, ...next })
    const paths = VOLATILE_KEYS.filter(key => config[key].get() !== candidate[key].get()).map(key => [key])
    for (const [key] of paths) config[key][WRITE](candidate[key].get())
    host.ctx.emit('loader/volatile-update', paths)
    return paths
  }
  return { host, config, commit, applied: () => applied }
}

test('M26 数值设置解析成 volatile 引用，开关和文字设置不是', () => {
  assert.equal(plugin.Config['~standard'].vendor, 'schemastery', 'the Loader reads volatile fields only from a schemastery schema')
  const parsed = plugin.Config({ verifyTimeoutSeconds: 30, pluginVerify: false })
  for (const key of ['verifyTimeoutSeconds', 'maxChainCostCny', 'maxChainTokens', 'wrapupRatio', 'handoffRatio', 'stallMinutes', 'maxConcurrentSessions']) {
    assert.equal(typeof parsed[key]?.get, 'function', `${key} is a volatile reference`)
  }
  assert.equal(parsed.verifyTimeoutSeconds.get(), 30)
  assert.equal(parsed.stallMinutes.get(), DEFAULT_CONFIG.stallMinutes, 'an absent numeric setting is its default')
  assert.equal(parsed.pluginVerify, false)
  assert.equal(parsed.truthDir, '.relay')
  assert.throws(() => plugin.Config({ wrapupRatio: 2 }), /wrapupRatio must be a number between 0 and 1/)
})

test('M26 保存数值设置不重启插件：loader/volatile-update 把新值写进 engine.config', (t) => {
  const { host, commit, applied } = hotHost(t, { verifyTimeoutSeconds: 900 })
  const engine = host.engine
  assert.equal(engine.config.verifyTimeoutSeconds, 900, 'the engine reads plain values, not references')
  const paths = commit({ verifyTimeoutSeconds: 30, maxChainTokens: 5000 })
  assert.deepEqual(paths.map(path => path[0]).sort(), ['maxChainTokens', 'verifyTimeoutSeconds'])
  assert.equal(applied(), 1, 'the plugin was not applied again')
  assert.equal(host.services.relay.engine, engine, 'the same engine runs on')
  assert.equal(engine.config.verifyTimeoutSeconds, 30)
  assert.equal(engine.config.maxChainTokens, 5000)
  assert.equal(engine.verifyTimeoutSeconds?.() ?? engine.config.verifyTimeoutSeconds, 30)
})

test('M26 热更新出非法组合（收尾线不低于换棒线）时不生效，运行中的值留着并告警', (t) => {
  const { host, commit } = hotHost(t, {})
  const warnings = []
  const warn = host.engine.warn.bind(host.engine)
  host.engine.warn = (message) => { warnings.push(message); warn(message) }
  commit({ wrapupRatio: 0.8 })
  assert.equal(host.engine.config.wrapupRatio, DEFAULT_CONFIG.wrapupRatio)
  assert.ok(warnings.some(line => /wrapupRatio must be lower than handoffRatio/.test(line)), warnings.join(' | '))
})

test('L16 保存一次设置只写改过的项，不把默认值写进配置', async (t) => {
  const saved = []
  const configEditor = { entries: () => [{ options: { id: 'longtask-relay' } }], edit: async (_entry, fn) => { saved.push(fn({}, {})) } }
  const { host } = hotHost(t, { maxChainTokens: 100 }, { configEditor })
  const { config, revision } = host.remote.getConfig()
  await host.remote.saveConfig({ ...config, stallMinutes: 20 }, revision)
  assert.equal(saved.length, 1)
  assert.deepEqual(saved[0], { ...BASE, maxChainTokens: 100, stallMinutes: 20 })
  for (const [key, value] of Object.entries(saved[0])) assert.notEqual(value, DEFAULT_CONFIG[key], `${key} is written only when it differs from its default`)
})

test('L16 旧版美元设置照旧换算成人民币（Loader 已填进全部默认值时也算）', (t) => {
  const { host } = hotHost(t, { maxChainCostUsd: 3 })
  assert.equal(host.engine.config.maxChainCostCny, 20)
})

/** A credential service as DSH's (dsh-credentials CredentialProvider): values under references, announced on change. */
function fakeCredentials(initial = {}) {
  const store = new Map(Object.entries(initial))
  let host
  const announce = ref => host?.ctx.emit('credentials/reference-updated', ref)
  return {
    store,
    bind(value) { host = value },
    async set(ref, value) { store.set(ref, value); announce(ref) },
    async unset(ref) { store.delete(ref); announce(ref) },
    async resolve(ref) { return store.has(ref) ? { value: store.get(ref), source: 'file' } : undefined },
    async describe(ref) { return { configured: store.has(ref) } },
  }
}
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve)) }
const SECRET = 'feishu-secret-value'
const HOOK = 'https://open.feishu.cn/open-apis/bot/v2/hook/token-value'

test('L16 飞书密钥和 Webhook 地址存进宿主凭据服务，配置行里没有明文，读接口不返回它们', async (t) => {
  const saved = []
  const credentials = fakeCredentials()
  const configEditor = { entries: () => [{ options: { id: 'longtask-relay' } }], edit: async (_entry, fn) => { saved.push(fn({}, {})) } }
  const { host } = hotHost(t, {}, { configEditor, credentials })
  credentials.bind(host)
  const { config, revision } = host.remote.getConfig()
  const answer = await host.remote.saveConfig({ ...config, feishuAppId: 'cli_x', feishuAppSecret: SECRET, notifyWebhook: HOOK }, revision)
  assert.equal(credentials.store.get('LONGTASK_RELAY_FEISHU_APP_SECRET'), SECRET)
  assert.equal(credentials.store.get('LONGTASK_RELAY_NOTIFY_WEBHOOK'), HOOK)
  assert.ok(!JSON.stringify(saved).includes(SECRET) && !JSON.stringify(saved).includes('token-value'), JSON.stringify(saved))
  assert.equal(saved[0].feishuAppId, 'cli_x')
  assert.equal(answer.config.feishuAppSecret, '(set)')
  const read = host.remote.getConfig().config
  assert.equal(read.feishuAppSecret, '(set)')
  assert.equal(read.notifyWebhook, '(set)')
  assert.equal(host.engine.config.feishuAppSecret, SECRET, 'the sender still has the value')
  // Sent back as read, it stays; sent empty, it is removed.
  await host.remote.saveConfig({ ...host.remote.getConfig().config, stallMinutes: 20 }, host.remote.getConfig().revision)
  assert.equal(credentials.store.get('LONGTASK_RELAY_FEISHU_APP_SECRET'), SECRET)
  await host.remote.saveConfig({ ...host.remote.getConfig().config, notifyWebhook: '' }, host.remote.getConfig().revision)
  assert.equal(credentials.store.has('LONGTASK_RELAY_NOTIFY_WEBHOOK'), false)
  assert.equal(host.engine.config.notifyWebhook, '')
})

test('L16 旧版写在配置里的明文自动迁进凭据服务，并从配置行删掉（连同旧版写进去的默认值）', async (t) => {
  const row = { feishuAppSecret: SECRET, notifyWebhook: HOOK, truthDir: '.relay', autoHandoff: true, pluginVerify: false, stallMinutes: 20 }
  const edits = []
  const entry = { options: { id: 'longtask-relay', config: row } }
  const configEditor = { entries: () => [entry], edit: async (_entry, fn) => { edits.push(fn(structuredClone(row), {})) } }
  const credentials = fakeCredentials()
  const { host } = hotHost(t, row, { configEditor, credentials })
  await settle()
  assert.equal(credentials.store.get('LONGTASK_RELAY_FEISHU_APP_SECRET'), SECRET)
  assert.equal(credentials.store.get('LONGTASK_RELAY_NOTIFY_WEBHOOK'), HOOK)
  assert.equal(edits.length, 1, 'the row was rewritten once')
  assert.deepEqual(edits[0], { pluginVerify: false, stallMinutes: 20 })
  assert.equal(host.remote.getConfig().config.feishuAppSecret, '(set)')
})

test('L16 启动时从凭据服务读回密钥；在别处改了凭据，插件读到新值', async (t) => {
  const credentials = fakeCredentials({ LONGTASK_RELAY_FEISHU_APP_SECRET: SECRET })
  const { host } = hotHost(t, {}, { credentials })
  credentials.bind(host)
  await settle()
  assert.equal(host.engine.config.feishuAppSecret, SECRET)
  assert.equal(host.engine.config.notifyWebhook, '')
  await credentials.set('LONGTASK_RELAY_NOTIFY_WEBHOOK', HOOK)
  await settle()
  assert.equal(host.engine.config.notifyWebhook, HOOK)
})

test('M26 旧版存满默认值的配置行：只改数值项时其余项原样保留，Loader 只看到 volatile 变化', async (t) => {
  const full = { ...DEFAULT_CONFIG, ...BASE }
  const saved = []
  const configEditor = { entries: () => [{ options: { id: 'longtask-relay', config: full } }], edit: async (_entry, fn) => { saved.push(fn(structuredClone(full), {})) } }
  const { host } = hotHost(t, full, { configEditor })
  await host.remote.saveConfig({ ...host.remote.getConfig().config, stallMinutes: 20 }, host.remote.getConfig().revision)
  const written = saved[0]
  for (const key of Object.keys(DEFAULT_CONFIG).filter(name => !VOLATILE_KEYS.includes(name))) assert.equal(written[key], full[key], `${key} is kept as stored`)
  assert.equal(written.stallMinutes, 20)
  assert.equal('cooldownMs' in written, false, 'a numeric default goes (a volatile change)')
  // A save that changes a switch reloads the plugin anyway; it writes the changed settings only.
  await host.remote.saveConfig({ ...host.remote.getConfig().config, stallMinutes: 20, autoHandoff: false }, host.remote.getConfig().revision)
  assert.deepEqual(saved[1], { ...BASE, stallMinutes: 20, autoHandoff: false })
})
