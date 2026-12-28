/**
 * H14: a chain head's `ask_user_question` (DSH dsh-tool-ask-user → `user-questions/request`) as a to-do.
 *
 * The question waits in the relay to-dos (lib/inbox.js waitingItems: panel, badge, Feishu, webhook) and in the rest of
 * the waterfall (DSH's own question card in the web UI) at once; the first answer goes back to the head's tool call and
 * the other is taken back. Workers and reviewers do not ask: lib/dsh-tool-policy.js refuses them the tool and tells them
 * to raise a blocker with options instead, which the head or a human answers.
 *
 * `next()` takes no arguments (cordis waterfall), so the rest of the chain gets a signal of its own on the shared request
 * object, as lib/head-approval.js does for approvals.
 */
import { randomUUID } from 'node:crypto'
import { RELAY_CODES, RelayError } from './chain-store.js'

/** Questions of heads waiting for an answer, on the engine: id → { id, chainId, sessionId, questions, at, answer, withdraw }. */
function pendingOf(engine) {
  return (engine.headQuestions ??= new Map())
}

/** The questions of one chain still waiting, for its status (lib/engine-views.js status → lib/inbox.js waitingItems). */
export function headQuestionsOf(engine, chainId) {
  return [...pendingOf(engine).values()].filter(entry => entry.chainId === chainId)
    .map(({ id, sessionId, questions, at }) => ({ id, sessionId, questions, at }))
}

/** The asked questions, kept to what a card shows and an answer names. */
function questionsOf(request) {
  return (Array.isArray(request?.questions) ? request.questions : []).map(question => ({
    id: String(question?.id ?? ''),
    question: String(question?.question ?? ''),
    ...(typeof question?.header === 'string' && question.header.length > 0 ? { header: question.header } : {}),
    ...(typeof question?.detail === 'string' && question.detail.length > 0 ? { detail: question.detail } : {}),
    options: (Array.isArray(question?.options) ? question.options : []).map(option => ({
      label: String(option?.label ?? ''),
      ...(typeof option?.description === 'string' && option.description.length > 0 ? { description: option.description } : {}),
    })),
    ...(question?.multiSelect === true ? { multiSelect: true } : {}),
  }))
}

/**
 * The `user-questions/request` waterfall entry: a head's question also waits as a relay to-do.
 * @param {import('./engine.js').RelayEngine} engine - relay engine.
 * @param {object} request - DSH AskUserQuestionRequestEvent.
 * @param {() => Promise<object>} next - the rest of the waterfall (DSH's web question card).
 * @returns {Promise<object>} the answer.
 */
export function handleQuestionRequest(engine, request, next) {
  const session = request?.agent?.session
  if (session === undefined) return next()
  let membership
  try { membership = engine.locate(session) } catch { membership = undefined }
  if (membership === undefined) return next()
  const { chain } = membership
  const owner = chain.sessions.find(entry => entry.sessionId === session.id)
  // Only the head asks: a worker or reviewer that got here (a guard not installed yet) goes to the host as before.
  if (owner === undefined || owner.role === 'reviewer' || engine.isWorker(owner) || chain.currentSessionId !== session.id) return next()
  const questions = questionsOf(request)
  if (questions.length === 0) return next()
  const outer = request.signal
  if (outer?.aborted) return next()
  const pending = pendingOf(engine)
  const id = `q-${randomUUID().slice(0, 8)}`
  const web = new AbortController()
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (settle) => {
      if (done) return
      done = true
      pending.delete(id)
      outer?.removeEventListener('abort', onAbort)
      engine.statusCache = null
      engine.notice(chain.chainId, 'question', { id, gone: true })
      settle()
    }
    const onAbort = () => finish(() => reject(outer.reason))
    outer?.addEventListener('abort', onAbort, { once: true })
    pending.set(id, {
      id,
      chainId: chain.chainId,
      sessionId: session.id,
      questions,
      at: new Date().toISOString(),
      // The relay's answer: the web card is taken back.
      answer: (answer) => {
        if (done) return false
        finish(() => resolve(answer))
        web.abort(new Error('answered in the relay to-dos'))
        return true
      },
    })
    engine.statusCache = null
    engine.notice(chain.chainId, 'question', { id })
    // The rest of the waterfall with a signal of its own: DSH's gateway withdraws the web card when it aborts.
    const combined = outer === undefined ? web.signal : AbortSignal.any([outer, web.signal])
    try {
      request.signal = combined
    } catch {
      engine.warn('could not give the question request a signal of its own: the web card stays after a relay answer')
    }
    Promise.resolve().then(next).then(
      answer => finish(() => resolve(answer)),
      (error) => {
        if (done) return
        // No web client (NO_PROVIDER) or a failed card: the relay to-do still waits for its answer.
        engine.warn(`the web card for ${session.id}'s question did not answer (${error instanceof Error ? error.message : String(error)}); it waits in the relay to-dos`)
      },
    )
  })
}

/**
 * Answer a head's question from the relay to-dos (panel, Feishu).
 * @param {import('./engine.js').RelayEngine} engine - relay engine.
 * @param {{ chainId: string, id: string, choice?: number, text?: string }} input - an option of a one-question card, or text.
 * @returns {{ chainId: string, id: string, answer: object }} what went back to the head.
 */
export function answerHeadQuestion(engine, { chainId, id, choice, text }) {
  const entry = pendingOf(engine).get(id)
  if (entry === undefined || entry.chainId !== chainId) throw new RelayError(RELAY_CODES.invalid, '这个提问已经回答过或不再等待')
  let answer
  if (Number.isInteger(choice)) {
    const [question] = entry.questions
    const option = entry.questions.length === 1 ? question.options[choice] : undefined
    if (option === undefined) throw new RelayError(RELAY_CODES.invalid, `没有第 ${choice + 1} 个选项`)
    answer = { answers: [{ id: question.id, selected: [option.label] }] }
  } else {
    const said = String(text ?? '').trim()
    if (said === '') throw new RelayError(RELAY_CODES.invalid, '要写回答')
    answer = { answers: entry.questions.map(question => ({ id: question.id, selected: [], custom: said })) }
  }
  if (!entry.answer(answer)) throw new RelayError(RELAY_CODES.invalid, '这个提问已经回答过或不再等待')
  try {
    const { store } = engine.findChain(chainId)
    engine.record(store, chainId, { kind: 'question.answered', actor: 'human', detail: { sessionId: entry.sessionId, id, ...(Number.isInteger(choice) ? { choice } : { text: answer.answers[0].custom }) } })
  } catch (error) {
    engine.warn(`could not record the answer to ${id}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return { chainId, id, answer }
}
