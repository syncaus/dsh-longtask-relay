/**
 * Long-task relay Feishu sidecar: an optional DSH plugin row mounted beside
 * `dsh-longtask-relay`. It consumes the relay service (`ctx.get('relay')`)
 * without the relay core importing any Feishu code.
 *
 * The sidecar renders relay waiting items as Feishu cards and intercepts DSH
 * native `approval/request` waterfall entries for relay sessions. A Feishu
 * approval is only a one-shot `allowed-once` grant from an allowlisted
 * approver; cancellation, timeout, disconnect and disposal fail closed or
 * delegate to the next native answerer.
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
    const offApproval = ctx.on('approval/request', (request, next) => handleApprovalRequest(ctx, engine, request, async () => {
      const outcome = await service.authorize(request)
      return outcome === undefined ? next() : outcome
    }), { prepend: true })
    return () => {
      try { offApproval() } catch { /* already disposed */ }
      service.dispose()
    }
  }, 'longtask-relay feishu sidecar')
}
