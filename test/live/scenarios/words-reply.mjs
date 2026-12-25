// H08: the chain waits for the user's own words; they are sent from the panel, then (another time) from a Feishu card.
// Each time the turn they start asks the model, the session still takes what the user types after, and after a restart
// the session opens and goes on. (1.15.0: the words go in without a source; the turn breaks on `reading 'kind'` with no
// model request, every later prompt breaks the same way, and the log does not open again.)
import { turn } from '../chain-kit.mjs'
import { chainOf, feature, startChain } from '../lib.mjs'
import { actOnCard } from '../../../lib/feishu-actions.js'

export const sources = ['H08']
export const config = { requireCommandApproval: false, featureReview: false }
export const timeout = 120

const blocker = words => ({ tool: 'relay_checkpoint', input: { blocker: { kind: 'external', who: 'human', action: 'deploy to production', userWords: words }, note: 'waiting for the user' } })
const broken = (kit, sessionId, since) => kit.events.filter(event => event.session === sessionId && event.type === 'turn/end' && event.at >= since && event.data?.reason?.kind === 'error')

async function answered(kit, agent, words, send) {
  const { model, waitFor, check, textOf } = kit
  const since = Date.now()
  const before = model.requests.length
  await send()
  const request = await waitFor(() => model.requests.slice(before).find(record => record.session === agent.id && textOf(record.body.messages.at(-1)?.content).includes(words)), `a request with ${words}`, 15000)
  check(request !== undefined, `the turn the words start asks the model with them (${words})`)
  await waitFor(() => agent.status === 'idle', 'the turn ends', 15000)
  check(broken(kit, agent.id, since).length === 0, 'that turn did not break', broken(kit, agent.id, since).map(event => event.data?.reason))
}

export const phases = [
  async (kit) => {
    const { model, check, save } = kit
    const { agent, chainId, isHead } = await startChain(kit, [feature('F001'), feature('F002')])
    save({ head: agent.id, chainId })
    model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, blocker('我授权部署'), { text: 'waiting for the words' }])
    check(await turn(kit, agent, 'deploy when I say so'), 'the head asked for the words')
    check(chainOf(kit, chainId).blocker?.userWords === '我授权部署', 'the chain waits for the user\'s words', chainOf(kit, chainId).blocker)
    model.play(isHead, [{ text: 'deploying now' }])
    await answered(kit, agent, '我授权部署', () => kit.panel('sayToSession', chainId, null, '我授权部署', 'pane'))
    check(chainOf(kit, chainId).blocker == null, 'the blocker is cleared')
    model.play(isHead, [{ text: 'plain answer' }])
    await answered(kit, agent, 'how is it going?', () => kit.say(agent.id, 'how is it going?'))
    // Once more, from a Feishu card's button.
    model.play(isHead, [blocker('我授权上线'), { text: 'waiting again' }])
    check(await turn(kit, agent, 'and the second deploy'), 'the head asked again')
    model.play(isHead, [{ text: 'second deploy' }])
    await answered(kit, agent, '我授权上线', () => actOnCard(kit.relay, { chainId, action: { type: 'user-words', words: '我授权上线', sessionId: null } }, 'say-as-is', { by: 'ou_live' }))
    model.play(isHead, [{ text: 'still fine' }])
    await answered(kit, agent, 'one more question', () => kit.say(agent.id, 'one more question'))
  },
  async (kit) => {
    const { model, check, load, waitFor } = kit
    const { head } = load()
    model.fallback = () => ({ text: 'back after the restart' })
    const before = model.requests.length
    await kit.say(head, 'are you there after the restart?')
    const asked = await waitFor(() => model.requests.slice(before).some(record => record.session === head), 'a request after the restart', 20000)
    check(asked === true, 'the session opens after the restart and asks the model')
    const agent = kit.ctx.agents.get(head)
    await waitFor(() => agent?.status === 'idle', 'the turn ends', 15000)
    check(broken(kit, head, 0).length === 0, 'its turn did not break', broken(kit, head, 0).map(event => event.data?.reason))
  },
]
