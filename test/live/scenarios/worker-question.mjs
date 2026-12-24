// H14 on the real host. A delegated worker that calls ask_user_question is refused (worker_cannot_ask: nobody watches
// its session, the question would wait unseen) and told to raise a decision blocker with options; that blocker is a
// to-do a human answers with a button, and the answer comes back to the worker as <relay_blocker_answer>, after which
// it goes on. The head's own ask_user_question waits as a relay to-do (kind question) beside DSH's web card at the
// gateway; an answer from the to-do goes back to the head's tool call and the web card is taken back.
// (1.15.0: the worker's question went to DSH's web card only and waited unseen; the head's question was no to-do.)
import { chainOf, feature, firstText, mark, startChain } from '../lib.mjs'

export const sources = ['H14']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false }
export const timeout = 200

export default async (kit) => {
  const { model, check, waitFor, log, ctx } = kit
  const results = {}
  // Everything after the model's last step: a tool list change can append its own notices after the tool result.
  const sinceStep = body => body.messages.slice(body.messages.findLastIndex(message => message.role === 'assistant') + 1).map(message => kit.textOf(message.content)).join('\n')
  const keep = (name, body) => { results[name] = sinceStep(body); log(name, results[name].replace(/\s+/g, ' ').slice(0, 300)) }
  const isWorker = body => /<relay_delegation>/.test(firstText(kit, body))
  const done = { text: 'done for this turn' }
  const question = [{ id: 'q1', question: 'Which database should F002 use?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }]

  const { agent, chainId } = await startChain(kit, [feature('F001'), feature('F002')])
  const isHead = body => mark('HEAD-SESSION')(body) && !isWorker(body)
  // The worker plays from its requests (it may be prompted again while it waits): ask, raise the blocker, wait, go on.
  let stage = 0
  model.fallback = (body) => {
    if (!isWorker(body)) return done
    switch (stage) {
      case 0: stage = 1; return { tool: 'ask_user_question', input: { questions: question } }
      case 1: keep('worker-ask', body); stage = 2
        return { tool: 'relay_checkpoint', input: { blocker: { kind: 'decision', who: 'model', action: 'Which database should F002 use?', options: ['Postgres', 'SQLite'], recommend: { option: 1, why: 'the plan names a server database' } } } }
      case 2: keep('worker-blocker', body); stage = 3; return { text: 'waiting for the answer' }
      case 3:
        if (!/relay_blocker_answer/.test(sinceStep(body))) return { text: 'still waiting for the answer' }
        keep('worker-answer', body); stage = 4
        return { tool: 'relay_checkpoint', input: { note: 'F002 goes on with the picked database' } }
      case 4: keep('worker-went-on', body); stage = 5; return { text: 'went on with F002' }
      default: return done
    }
  }
  model.delay = 100

  // Freeze and delegate in the head's first scripted turn.
  const head = model.play(isHead, [
    { tool: 'relay_checkpoint', input: { note: 'freeze the list' } },
    body => (keep('freeze', body), { tool: 'relay_spawn', input: { features: ['F002'] } }),
    body => (keep('spawned', body), { text: 'the worker is on F002' }),
  ])
  await kit.say(agent.id, 'HEAD-SESSION: freeze the list, then delegate F002')
  await waitFor(() => head.steps.length === 0, 'the head froze and delegated', 60000)
  check(/"ok":\s*true/.test(results.freeze ?? ''), 'the checkpoint froze the list', results.freeze)
  await waitFor(() => stage >= 3, 'the worker asked and raised its blocker', 60000)
  const worker = chainOf(kit, chainId)?.sessions.find(session => session.role === 'worker')

  // The worker: refused, told to raise a blocker with options.
  check(/worker_cannot_ask/.test(results['worker-ask'] ?? ''), 'the worker\'s ask_user_question is refused with worker_cannot_ask', results['worker-ask'])
  check(/blocker/.test(results['worker-ask'] ?? '') && /options/.test(results['worker-ask'] ?? ''), 'the refusal tells it to raise a blocker with options', results['worker-ask'])
  check(/"ok":\s*true/.test(results['worker-blocker'] ?? ''), 'the worker\'s decision blocker is accepted', results['worker-blocker'])
  check(!(ctx.get('typertGateway')?.getPendingRemoteEvents?.() ?? []).some(event => event.event === 'user-questions/request'), 'the worker\'s question never reached the web card', ctx.get('typertGateway')?.getPendingRemoteEvents?.())

  // A human sees it as a to-do with a button per option and picks the second.
  const blockerItem = async () => (await kit.panel('listChains')).inbox.find(item => item.chainId === chainId && item.kind === 'blocker' && item.action?.type === 'answer-blocker' && item.action?.sessionId === worker?.sessionId)
  const item = await waitFor(blockerItem, 'the worker\'s blocker in the to-dos', 30000)
  check(item !== undefined && /Which database/.test(item.text ?? '') && (item.buttons ?? []).length >= 2, 'the to-dos list the worker\'s question with its options', item)
  if (item !== undefined) log('press', await kit.panel('inboxAct', item.key, 'choose:1').catch(error => ({ error: error.message })))
  await waitFor(() => stage >= 5, 'the worker got the answer and went on', 60000)
  check(/relay_blocker_answer/.test(results['worker-answer'] ?? '') && /SQLite/.test(results['worker-answer'] ?? ''), 'the picked option comes back to the worker as relay_blocker_answer', results['worker-answer'])
  check(/"ok":\s*true/.test(results['worker-went-on'] ?? ''), 'the worker goes on after the answer (its next checkpoint is accepted)', results['worker-went-on'])

  // The head asks: a relay to-do of kind question beside DSH's web card; the to-do's answer reaches its tool call.
  await waitFor(() => agent.status === 'idle', 'the head idle', 60000)
  const asking = model.play(isHead, [
    { tool: 'ask_user_question', input: { questions: [{ id: 'q1', question: 'Which region should the demo deploy to?', options: [{ label: 'EU' }, { label: 'US' }] }] } },
    body => (keep('head-answer', body), { text: 'going on with the answer' }),
  ])
  await kit.say(agent.id, 'HEAD-SESSION: ask the human which region')
  const questionItem = async () => (await kit.panel('listChains')).inbox.find(entry => entry.chainId === chainId && entry.kind === 'question')
  const asked = await waitFor(questionItem, 'the head\'s question in the to-dos', 30000)
  const pendingQuestions = () => (ctx.get('typertGateway')?.getPendingRemoteEvents?.() ?? []).filter(event => event.event === 'user-questions/request')
  const webBefore = pendingQuestions()
  log('gateway before the answer', webBefore)
  check(asked !== undefined && asked.action?.type === 'answer-question' && /Which region/.test(asked.text ?? ''), 'the head\'s question is a to-do of kind question', asked)
  check(webBefore.length === 1, 'DSH\'s web question card waits at the gateway beside it', webBefore)
  if (asked !== undefined) log('press', await kit.panel('inboxAct', asked.key, 'choose:0').catch(error => ({ error: error.message })))
  await waitFor(() => asking.steps.length === 0, 'the head got its answer', 30000)
  check(/tool_result/.test(results['head-answer'] ?? '') && /EU/.test(results['head-answer'] ?? ''), 'the picked option comes back to the head\'s tool result', results['head-answer'])
  await waitFor(() => pendingQuestions().length === 0, 'the web card taken back', 10000)
  check(pendingQuestions().length === 0, 'the web question card is taken back at the gateway', pendingQuestions())
  check(!(await kit.panel('listChains')).inbox.some(entry => entry.chainId === chainId && entry.kind === 'question'), 'the question to-do is gone after the answer')
}
