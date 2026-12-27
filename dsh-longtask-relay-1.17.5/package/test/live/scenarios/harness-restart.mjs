// The harness itself: a model error and an answer cut at the output limit reach the host; a restart keeps the data and
// starts with nothing loaded.
import { mark } from '../lib.mjs'

export const timeout = 90

export const phases = [
  async (kit) => {
    const { model, waitFor, check, events } = kit
    const agent = await kit.open()
    const mine = mark('HARNESS-SESSION')
    model.play(mine, [{ error: { status: 400, type: 'invalid_request_error', message: 'the fake model refuses this one' } }])
    await kit.say(agent.id, 'HARNESS-SESSION: first')
    await waitFor(() => agent.status === 'idle' && events.some(event => event.session === agent.id && event.type === 'turn/end'), 'the failed turn', 30000)
    const failed = events.filter(event => event.session === agent.id && event.type === 'turn/end').at(-1)
    check(failed?.data?.reason?.kind !== 'completed', 'a model error ends the turn without completing it', failed?.data?.reason)
    const before = kit.requestsOf(agent.id)
    model.play(mine, [{ text: 'cut off here', maxTokens: true }])
    await kit.say(agent.id, 'HARNESS-SESSION: second')
    await waitFor(() => kit.requestsOf(agent.id) > before && agent.status === 'idle', 'the cut answer', 30000)
    check(kit.requestsOf(agent.id) > before, 'requests are counted per session', { before, after: kit.requestsOf(agent.id) })
    const lastEnd = events.filter(event => event.session === agent.id && event.type === 'turn/end').at(-1)
    check(lastEnd?.data?.reason?.kind === 'max-tokens', 'an answer cut at the output limit ends the turn as max-tokens', lastEnd?.data?.reason)
    kit.save({ sessionId: agent.id })
  },
  async (kit) => {
    const { check, ctx } = kit
    const { sessionId } = kit.load()
    check(typeof sessionId === 'string', 'the state of the first phase is read back')
    check(ctx.agents.get(sessionId) === undefined, 'after the restart the session is not loaded')
    const found = await ctx.get('sessionController').resolveAgent(sessionId)
    check(found.agent?.id === sessionId, 'resolveAgent loads the session again', found.error?.message)
    const messages = found.agent?.session?.deriveMessages?.() ?? []
    check(JSON.stringify(messages).includes('HARNESS-SESSION: second'), 'the session log was kept across the restart')
  },
]
