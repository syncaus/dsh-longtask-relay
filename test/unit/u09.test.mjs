// U09: small fixes found by the feature reviews after G4 was merged (P40, P41, P42 of the chain's problem list).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import * as plugin from '../../index.js'
import { resolveConfig } from '../../lib/config.js'

const BASE = { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false }

test('P40 设置页两个超时的最小值与后端校验一致：界面允许的最小值后端收，再小一档后端拒', () => {
  const source = readFileSync(new URL('../../client.js', import.meta.url), 'utf8')
  for (const key of ['verifyTimeoutSeconds', 'baselineTrialTimeoutSeconds']) {
    const line = source.split('\n').find(text => text.includes(`key: '${key}'`))
    assert.ok(line, `${key} is on the settings page`)
    const min = Number(/min: (\d+)/.exec(line)?.[1])
    const max = Number(/max: (\d+)/.exec(line)?.[1])
    assert.doesNotThrow(() => resolveConfig({ [key]: min }), `${key}: the page minimum ${min} is accepted`)
    assert.throws(() => resolveConfig({ [key]: min - 1 }), `${key}: below the page minimum is refused`)
    assert.doesNotThrow(() => resolveConfig({ [key]: max }), `${key}: the page maximum ${max} is accepted`)
    assert.throws(() => resolveConfig({ [key]: max + 1 }), `${key}: above the page maximum is refused`)
  }
})

test('P41 README 不再说 auth、headMode「保留为兼容字段」，与「已不再读取的旧设置」一致', () => {
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8')
  assert.ok(/已不再读取的旧设置[^\n]*`auth`[^\n]*`headMode`/.test(readme))
  assert.equal(readme.includes('兼容字段'), false)
})

/** The relay service as the Host hands it out: a cordis traceable proxy wraps every function it reads in a new Proxy. */
function traced(service) {
  return new Proxy(service, {
    get: (target, prop) => {
      const value = Reflect.get(target, prop)
      return typeof value === 'function' && typeof prop !== 'symbol' ? new Proxy(value, { apply: (fn, self, args) => Reflect.apply(fn, self, args) }) : value
    },
  })
}

test('P42 飞书侧挂停用后 relay.feishuTester 被清掉（relay 是追踪代理、读出的函数每次是新 Proxy 时也清）', async (t) => {
  const host = createHost({ plugin, config: BASE })
  t.after(() => host.dispose())
  const relay = traced(host.remote)
  assert.notEqual(relay.feishuTest, relay.feishuTest, 'the stand-in wraps functions as cordis does')
  const sidecar = await import('../../feishu/index.js')
  const disposers = []
  sidecar.apply({ get: name => (name === 'relay' ? relay : undefined), effect: (fn) => { disposers.push(fn()) }, on: () => () => {} })
  assert.equal(typeof host.remote.feishuTester, 'function', 'the sidecar handed its tester over')
  for (const dispose of disposers.splice(0)) dispose?.()
  assert.equal(host.remote.feishuTester, null, 'the tester goes with the sidecar')
  assert.match((await host.remote.feishuTest()).message, /飞书侧挂没有加载/)
})
