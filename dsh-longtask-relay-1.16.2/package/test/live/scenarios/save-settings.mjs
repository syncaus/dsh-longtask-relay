// M26 (U03a): saving settings in the panel while a verify command runs, on the real host. A numeric setting is volatile
// (lib/config.js VOLATILE_KEYS): the Loader commits it into the running plugin, so the plugin is not restarted, the
// verify command runs to its end and its result is recorded, and the new value applies. L16: the profile patch then holds
// only the settings that differ from their defaults.
// Then the cap of a chain whose final review the cap stopped (paused/review-failed) is raised from its to-do
// (raise-budget): the budget item goes, the budget blocker is cleared and the review runs again (P38: no second press),
// and the plugin is not restarted either.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chainOf, featuresOf, feature, startChain } from '../lib.mjs'

export const sources = ['M26', 'L16']
export const config = { requireCommandApproval: false, featureReview: false, maxChainTokens: 3_000_000 }
export const timeout = 240

const HANG = { text: 'waiting', delay: 10 * 60_000 }
// A verify command that takes a while and says when it starts and ends.
const SLOW = "const fs = require('fs'); fs.appendFileSync('slow.log', 'start ' + process.pid + '\\n'); setTimeout(() => { fs.appendFileSync('slow.log', 'end ' + process.pid + '\\n'); process.exit(0) }, 8000)\n"

export default async function scenario(kit) {
  const { model, check, waitFor, log } = kit
  writeFileSync(join(kit.ws, 'slow.js'), SLOW)
  const relay = kit.ctx.get('relay')
  const engine = relay.engine
  const { agent, chainId, isHead } = await startChain(kit, [feature('F001', { verify: 'node slow.js' }), feature('F002')], { objective: 'settings demo' })
  // Only now: the first turn ends on the default answer (a hanging one keeps it busy and the chain never freezes).
  model.fallback = () => HANG
  const passF001 = { tool: 'relay_checkpoint', input: { features: [{ id: 'F001', passes: true, evidence: 'ran node slow.js for F001: exit 0', coverage: 'full' }] } }
  model.play(isHead, [
    { tool: 'relay_checkpoint', input: { note: 'freeze the list' } },
    passF001,
    { tool: 'relay_checkpoint', input: { features: [{ id: 'F002', passes: true, evidence: 'ran node check.js for F002: exit 0', coverage: 'full' }] } },
    // The final review then waits (its model never answers); the head's next answer passes the cap once the reviewer
    // works, so the cap cancels its turn (on the finish answer itself the usage can land before the reviewer starts).
    { tool: 'relay_finish', input: { evidence: 'every feature passes; node check.js exits 0' } },
    async () => {
      await waitFor(() => chainOf(kit, chainId)?.sessions.some(entry => entry.role === 'reviewer' && typeof entry.featureReview !== 'string' && entry.retiredAt == null && kit.ctx.get('agents')?.get(entry.sessionId)?.status !== undefined && kit.ctx.get('agents').get(entry.sessionId).status !== 'idle'), 'the final reviewer works', 60000)
      return { text: 'finished', usage: { input_tokens: 4_000_000, output_tokens: 20 } }
    },
  ])
  await kit.say(agent.id, 'HEAD-SESSION: go on')

  // 1. The head's pass of F001 runs node slow.js; the settings are saved while it runs.
  const runs = () => (existsSync(join(kit.ws, 'slow.log')) ? readFileSync(join(kit.ws, 'slow.log'), 'utf8') : '').split('\n').filter(Boolean)
  const asked = () => model.requests.some(record => record.step === passF001)
  const running = await waitFor(() => {
    if (!asked()) return undefined
    const lines = runs()
    const open = lines.filter(line => line.startsWith('start ')).map(line => line.slice(6)).filter(pid => !lines.includes(`end ${pid}`))
    return open.length > 0 && open
  }, 'the verify of F001 runs', 60000)
  check(running !== undefined, 'F001: its verify command (node slow.js) runs', runs())
  const { config: before, revision } = await kit.panel('getConfig')
  let saved
  try { saved = await kit.panel('saveConfig', { ...before, stallMinutes: 33, verifyTimeoutSeconds: 600 }, revision) } catch (error) { saved = { error: error.message } }
  check(saved?.error === undefined, 'the panel saved the settings', saved)
  check(kit.ctx.get('relay')?.engine === engine, 'the plugin was not restarted by the save')
  check(engine.config.stallMinutes === 33 && engine.config.verifyTimeoutSeconds === 600, 'the new values apply at once', { stallMinutes: engine.config.stallMinutes, verifyTimeoutSeconds: engine.config.verifyTimeoutSeconds })
  check(running !== undefined && running.every(pid => !runs().includes(`end ${pid}`)), 'the verify command still ran when the save returned', runs())
  const passed = await waitFor(() => featuresOf(kit, chainId)?.features.find(item => item.id === 'F001')?.passes === true, 'F001 passes', 60000)
  check(passed === true, 'F001: the verify command ran to its end and its result was recorded', featuresOf(kit, chainId)?.features.find(item => item.id === 'F001'))
  check(running !== undefined && running.every(pid => runs().includes(`end ${pid}`)), 'the verify process that ran during the save ended by itself', runs())
  check((await kit.panel('getConfig')).config.stallMinutes === 33, 'the panel reads the new value back')
  const patch = readFileSync(join(kit.run, 'home', 'profiles', 'web', 'cordis.patch.yml'), 'utf8')
  log('profile patch', patch)
  check(/stallMinutes: 33/.test(patch) && /verifyTimeoutSeconds: 600/.test(patch), 'L16: the changed settings are written', patch)
  check(!/truthDir|wrapupRatio|cooldownMs|feishuEnabled/.test(patch), 'L16: no default is written into the profile patch', patch)
  // L16 (U03b): the Feishu secret and the webhook address go to the Host's credential service, not into the patch.
  const secret = 'live-feishu-secret-4711'
  const hook = 'http://127.0.0.1:9/hook?token=live-token-4711'
  const current = await kit.panel('getConfig')
  try { saved = await kit.panel('saveConfig', { ...current.config, feishuAppSecret: secret, notifyWebhook: hook }, current.revision) } catch (error) { saved = { error: error.message } }
  check(saved?.error === undefined && saved.config.feishuAppSecret === '(set)' && saved.config.notifyWebhook === '(set)', 'the secrets were saved and read back masked', saved)
  const credentials = kit.ctx.get('credentials')
  check((await credentials?.resolve('LONGTASK_RELAY_FEISHU_APP_SECRET'))?.value === secret && (await credentials?.resolve('LONGTASK_RELAY_NOTIFY_WEBHOOK'))?.value === hook, 'the Host credential service holds both')
  const patched = readFileSync(join(kit.run, 'home', 'profiles', 'web', 'cordis.patch.yml'), 'utf8')
  check(!patched.includes(secret) && !patched.includes('live-token-4711'), 'no plaintext secret in the profile patch', patched)
  check(kit.ctx.get('relay')?.engine === engine && engine.config.feishuAppSecret === secret, 'the plugin was not restarted and the sender has the value')
  await kit.panel('saveConfig', { ...saved.config, notifyWebhook: '' }, saved.revision).catch(error => log('could not clear the webhook', error.message))
  // X10: a forced handoff above the Host's compaction threshold (compaction-basic, 0.8 by default) is refused in words.
  const ids = kit.ctx.get('configEditor')?.entries().map(entry => entry.options?.id) ?? []
  check(ids.includes('compaction-basic'), 'the config editor lists the Host compaction row', ids)
  const latest = await kit.panel('getConfig')
  let refused
  try { await kit.panel('saveConfig', { ...latest.config, handoffRatio: 0.85 }, latest.revision); refused = { error: 'accepted' } } catch (error) { refused = { message: error.message } }
  check(/必须低于 DSH 自动压缩阈值 0\.8/.test(refused.message ?? ''), 'handoffRatio 0.85 is refused with the Host threshold named', refused)

  // 2. The cap stops the final review; raising it from its to-do takes the budget item away without a restart.
  const stopped = await waitFor(() => chainOf(kit, chainId)?.pausedBy === 'review-failed', 'the final review stopped', 90000)
  check(stopped !== undefined, 'the final review the cap stopped (paused/review-failed)', { status: chainOf(kit, chainId)?.status, pausedBy: chainOf(kit, chainId)?.pausedBy })
  const budget = await waitFor(async () => (await kit.panel('listChains')).inbox.find(item => item.chainId === chainId && item.kind === 'budget'), 'the budget item', 30000)
  check(budget?.action?.type === 'raise-budget', 'the panel lists the budget to-do with raise-budget', budget)
  if (budget === undefined) return
  let answer
  try { answer = await kit.panel('inboxAct', budget.key, budget.buttons?.[0]?.act ?? 'raise') } catch (error) { answer = { error: error.message } }
  check(answer?.error === undefined, 'raise-budget pressed', answer)
  check(kit.ctx.get('relay')?.engine === engine, 'the plugin was not restarted by raise-budget')
  check(engine.config.maxChainTokens === budget.action.to, 'the cap is raised at once', { maxChainTokens: engine.config.maxChainTokens, to: budget.action.to })
  // P38: one to-do at the cap (the budget blocker is not listed beside it), and the raise lets the review go on.
  check(!(await kit.panel('listChains')).inbox.some(item => item.chainId === chainId && item.kind === 'blocker'), 'P38: no blocker to-do beside the budget item')
  const after = await waitFor(async () => {
    const inbox = (await kit.panel('listChains')).inbox.filter(item => item.chainId === chainId)
    const chain = chainOf(kit, chainId)
    return !inbox.some(item => item.kind === 'budget' || item.kind === 'blocker') && chain?.status === 'reviewing' && (chain.blocker ?? null) === null && inbox
  }, 'the budget item goes and the review runs again', 20000)
  check(after !== undefined, 'P38: the budget item went, the budget blocker is cleared and the review runs again', { status: chainOf(kit, chainId)?.status, blocker: chainOf(kit, chainId)?.blocker, inbox: (await kit.panel('listChains')).inbox.filter(item => item.chainId === chainId).map(item => item.key) })
}
