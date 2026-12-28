// H06: DSH refuses the head's wrap-up the first time it is handed in. The refusal is not recorded as a wrap-up sent nor
// spends the cooldown, and the wrap-up is handed in again and reaches the head. (1.15.0: wrap-ups and continues handed in
// at a step boundary are refused, and the next try waits for the cooldown and an event that may not come.)
// M20 (phase 2): once its wrap-up went out the head is idle, and the person switches its approval policy: DSH parks a
// notice in the head's inbox. The wrap-up still ends in a handoff at its deadline. (1.15.0: any message in the inbox held
// every evaluation, so the chain stayed with the old head, and the plugin's own notices were held behind it.)
import { auditLines, chainOf, feature, startChain } from '../lib.mjs'

export const sources = ['H06', 'M20']
// M21: the pressure is the larger of the last usage and the host's own estimate, which counts the tool definitions and the
// relay_start prompt (about 27k tokens right after the start): under a 50k window that alone passed the wrap-up line before
// the refusal below was in place. At 80k the estimate stays under the line (40k) and the 44k answers pass it, under the
// handoff line (56k).
// The evaluation comes once per cooldown (5 s) and the goal's rounds run on meanwhile: on a fast machine the default 16
// were used up first, the chain went to a new session and the old one never got its wrap-up (#3).
export const config = { requireCommandApproval: false, featureReview: false, compactTokenLimit: 80000, wrapupTimeoutMinutes: 1, goalRoundsPerHandoff: 200 }
export const timeout = 150

export const phases = [async (kit) => {
  const { model, check, waitFor, log, textOf } = kit
  const { agent, chainId, isHead } = await startChain(kit, [feature('F001'), feature('F002')])
  const refused = []
  for (const name of ['followup', 'steer']) {
    const original = agent[name].bind(agent)
    agent[name] = (message) => {
      if (refused.length === 0 && textOf(message.content).includes('<relay_wrapup>')) {
        const entry = { name, at: Date.now(), wrapupAt: chainOf(kit, chainId).wrapupAt ?? null }
        refused.push(entry)
        // The plugin handles the refusal in the same synchronous stack; look right after that, before the next step's
        // try (which may come within milliseconds) records a wrap-up that did go in.
        queueMicrotask(() => {
          entry.after = { wrapupAt: chainOf(kit, chainId).wrapupAt ?? null, lastEvaluatedAt: kit.engine.statsFor(agent.id).lastEvaluatedAt }
        })
        throw new Error('session append cannot reenter while another append is being published')
      }
      return original(message)
    }
  }
  // Every answer keeps the context where the read put it: the goal's rounds run on meanwhile, and an answer without usage
  // would drop the pressure under the wrap-up line before the cooldown lets the evaluation see it.
  model.fallback = () => ({ text: 'working', delay: 200, usage: { input_tokens: 44000 } })
  model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, { tool: 'read', input: { file_path: 'src/a.js' }, usage: { input_tokens: 44000 } }, { text: 'read it', usage: { input_tokens: 44000 } }])
  await kit.say(agent.id, 'freeze the list and read a file')
  check(await waitFor(() => refused.length > 0, 'the refused wrap-up', 20000), 'DSH refused the first wrap-up')
  await waitFor(() => refused[0].after !== undefined, 'the look after the refusal', 5000)
  check(refused[0].after?.wrapupAt === null, 'the refused wrap-up is not recorded as sent', refused[0].after)
  check(refused[0].after?.lastEvaluatedAt === 0, 'it spent no cooldown', refused[0].after)
  const reached = await waitFor(() => model.requests.find(record => record.session === agent.id && record.at > refused[0].at
    && JSON.stringify(record.body.messages).includes('<relay_wrapup>')), 'the wrap-up in a request', 20000)
  check(reached !== undefined, 'the wrap-up is handed in again and reaches the head')
  check(typeof chainOf(kit, chainId).wrapupAt === 'string', 'the wrap-up that went in is recorded')
  log('refused', refused, 'reached after', reached === undefined ? null : reached.at - refused[0].at, 'ms')
  log('decisions', auditLines(kit, chainId).filter(line => /supervisor\.decision/.test(line)).length)
}, async (kit) => {
  const { model, check, waitFor, log, ctx } = kit
  const { agent, chainId, isHead } = await startChain(kit, [feature('F001'), feature('F002')])
  model.fallback = () => ({ text: 'noted', delay: 200, usage: { input_tokens: 44000 } })
  model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, { tool: 'read', input: { file_path: 'src/a.js' }, usage: { input_tokens: 44000 } }, { text: 'read it', usage: { input_tokens: 44000 } }])
  await kit.say(agent.id, 'freeze the list and read a file')
  check(await waitFor(() => typeof chainOf(kit, chainId).wrapupAt === 'string', 'the wrap-up', 20000), 'the wrap-up went out')
  await waitFor(() => agent.status === 'idle' && agent.inbox.nextTurn.length === 0, 'idle after the wrap-up', 20000)
  const approval = ctx.get('approval')
  check(typeof approval?.setPolicy === 'function', 'the host offers its approval service')
  approval.setPolicy(agent, 'never')
  check(agent.inbox.nextStep.some(message => message.source?.kind === 'user-approval') && agent.status === 'idle', 'DSH parked its notice in the idle head', agent.inbox.nextStep.map(message => message.source))
  const moved = await waitFor(() => chainOf(kit, chainId).currentSessionId !== agent.id, 'the handoff', 100000)
  check(moved === true, 'the wrap-up ended in a handoff past the parked notice', { head: chainOf(kit, chainId).currentSessionId, handoffs: chainOf(kit, chainId).handoffCount })
  log('handoffs', chainOf(kit, chainId).handoffCount)
}]
