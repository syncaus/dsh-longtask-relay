/**
 * Long-task relay Feishu sidecar: an optional DSH plugin row mounted beside
 * `dsh-longtask-relay`. It consumes the relay service (`ctx.get('relay')`)
 * without the relay core importing any Feishu code.
 *
 * The sidecar renders relay waiting items as Feishu cards and intercepts DSH
 * native `approval/request` waterfall entries for relay sessions. A Feishu
 * approval is only a one-shot `allowed-once` grant from an allowlisted
 * approver. The card races the next native answerers (lib/head-approval.js):
 * whichever answers first counts and the other is taken back.
 */
import { relayHome } from '../lib/home.js'
import { startFeishuWatch } from '../lib/feishu-service.js'
import { handleApprovalRequest } from '../lib/head-approval.js'

export const name = 'longtask-relay-feishu'

/** Wait for the main relay plugin's Remote service before mounting. */
export const inject = ['relay']

export function apply(ctx) {
  const relay = ctx.get('relay') ?? ctx.relay
  const engine = relay?.engine
  if (engine === undefined) return
  ctx.effect(() => {
    const service = startFeishuWatch(ctx, engine, relay, relayHome())
    // H14: the Feishu card and the rest of the waterfall (DSH's web card, the head) wait at once; the first answer counts.
    const offApproval = ctx.on('approval/request', (request, next) => handleApprovalRequest(ctx, engine, request, next, { remote: (pending, signal) => service.authorize(pending, signal) }), { prepend: true })
    // L17: the settings page's 「发送测试卡片」 reaches this sidecar through the relay service (relay/feishuTest).
    // P42: on the Host `relay` is a cordis traceable proxy whose reads wrap a function in a new Proxy each time, so the
    // tester is recognised by a mark read through that Proxy, not by identity.
    const mark = Symbol('longtask-relay feishu tester')
    const tester = Object.assign(() => service.sendTest(), { [mark]: true })
    relay.feishuTester = tester
    return () => {
      if (relay.feishuTester?.[mark] === true) relay.feishuTester = null
      try { offApproval() } catch { /* already disposed */ }
      service.dispose()
    }
  }, 'longtask-relay feishu sidecar')
}
