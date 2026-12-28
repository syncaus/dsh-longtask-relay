// M01: /relay compact, typed in the chain head's session on the real host, compacts it, and the session goes on: the
// next thing said to it reaches the model with the compacted history. (1.15.0: the plugin opened the agent's maintenance
// transaction itself and called the host's compactNow inside it; compactNow opens its own, so every call failed with
// "native compaction did not run".)
import { frozenChain, turn } from '../chain-kit.mjs'

export const sources = ['M01']
// The goal goes on by itself between the exchanges, and this model answers at once: on a fast machine its 16 rounds were
// used up just as the compaction ran, and the handoff that follows cancelled it.
export const config = { requireCommandApproval: false, featureReview: false, goalRoundsPerHandoff: 1000 }
export const timeout = 150

export default async (kit) => {
  const { model, waitFor, check, log, events, textOf } = kit
  const { agent, isHead } = await frozenChain(kit)
  // Some history to compact: a few plain exchanges.
  for (const at of [1, 2, 3, 4]) {
    model.play(isHead, [{ text: `answer number ${at}: ${'details '.repeat(200)}` }])
    check(await turn(kit, agent, `question number ${at}: ${'context '.repeat(200)}`), `exchange ${at} ends`)
  }
  // Whatever the host asks while compacting (its summary request) is answered by the fallback with this summary.
  model.fallback = () => ({ text: 'COMPACT-SUMMARY: the head froze the list and answered four questions.', delay: 500 })
  const commands = kit.ctx.get('commands')
  check(typeof commands?.execute === 'function', 'the host has a command registry')
  const since = Date.now()
  const before = model.requests.length
  let outcome
  try {
    outcome = await commands.execute(agent, '/relay compact', [], new AbortController().signal)
  } catch (error) {
    outcome = { threw: error?.stack ?? String(error) }
  }
  log('compact result', outcome)
  check(outcome?.result?.kind === 'success', '/relay compact succeeds', outcome)
  check(/^Compacted /.test(outcome?.result?.text ?? ''), 'it says the session was compacted', outcome?.result?.text)
  const ended = await waitFor(() => events.find(event => event.session === agent.id && event.type === 'compaction/end' && event.at >= since), 'compaction/end', 5000)
  check(ended !== undefined && ended.data?.error === undefined, 'the host recorded a compaction without error', ended?.data)
  log('requests while compacting', model.requests.length - before)

  // The session goes on.
  model.fallback = () => ({ text: 'ok, nothing more to do in this turn.', delay: 2500 })
  model.play(isHead, [{ text: 'still here after the compaction' }])
  const asked = model.requests.length
  check(await turn(kit, agent, 'AFTER-COMPACT: are you still there?'), 'the turn after the compaction ends')
  const next = model.requests.slice(asked).find(record => record.session === agent.id && textOf(record.body.messages.at(-1)?.content).includes('AFTER-COMPACT'))
  check(next !== undefined, 'the session asks the model after the compaction')
  if (next !== undefined) {
    const all = JSON.stringify(next.body.messages)
    check(all.includes('COMPACT-SUMMARY'), 'the request carries the compacted summary')
    // DSH 0.4 quotes the end of the conversation in the message that carries the summary; no exchange is sent as its own.
    const own = next.body.messages.filter(message => /(?:question|answer) number \d: /.test(JSON.stringify(message.content)) && !JSON.stringify(message.content).includes('COMPACT-SUMMARY'))
    check(own.length === 0, 'the compacted exchanges are not sent again as messages of their own', { own: own.length })
  }
  const broken = events.filter(event => event.session === agent.id && event.type === 'turn/end' && event.at >= since && event.data?.reason?.kind === 'error')
  check(broken.length === 0, 'no turn broke after the compaction', broken.map(event => event.data?.reason))
}
