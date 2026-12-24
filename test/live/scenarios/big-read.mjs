// H09: a session on a chain reads a 26 KB file and gets what a plain session gets. The head, a feature reviewer and the
// final reviewer each read the same 600-line file with the host's read tool; the tool result their next model request
// carries is compared with the plain session's, character for character. (1.15.0: the plugin ran the host's
// tool-result pruner after every result of a chain session, so they got the first 4,096 and the last 1,024 characters
// and line 300 was gone.)
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chainOf, feature, firstText, mark, playChain, startChain } from '../lib.mjs'

export const sources = ['H09']
export const config = { requireCommandApproval: false, featureReview: true, independentReview: true }
export const timeout = 180

const LINES = Array.from({ length: 600 }, (_, at) => `line ${String(at + 1).padStart(3, '0')} ${'abcdefghij'.repeat(3)}0123`)
const MIDDLE = 'line 300 '

export default async (kit) => {
  const { model, waitFor, check, equal, log, toolResults } = kit
  const file = join(kit.ws, 'big.txt')
  writeFileSync(file, `${LINES.join('\n')}\n`)
  const read = { tool: 'read', input: { file_path: file } }
  const resultIn = body => toolResults(body).find(text => text.includes('line 001 '))

  // A plain session first: the baseline.
  const plain = await kit.open()
  model.play(mark('PLAIN-SESSION'), [read, { text: 'read it' }])
  await kit.say(plain.id, 'PLAIN-SESSION: read big.txt')
  const baseline = await waitFor(() => model.requests.filter(record => record.session === plain.id).map(record => resultIn(record.body)).find(Boolean), 'the plain session\'s read result', 20000)
  await waitFor(() => plain.status === 'idle', 'the plain session idles', 15000)
  check(typeof baseline === 'string' && baseline.length > 20000, 'the plain session gets the whole file', { length: baseline?.length })
  check(baseline?.includes(MIDDLE) === true, 'the plain session sees line 300')

  // A chain: its head, the feature reviewer and the final reviewer each read the file once.
  let chainId
  playChain(kit, () => ({ chainId }))
  const base = model.fallback
  const got = {}
  const roleOf = (body) => {
    const first = firstText(kit, body)
    if (/<relay_feature_review>/.test(first)) return 'feature reviewer'
    if (/<relay_review>/.test(first)) return 'final reviewer'
    return 'head'
  }
  model.fallback = (body, record) => {
    const role = roleOf(body)
    const result = resultIn(body)
    if (result !== undefined) got[role] ??= result
    else if (got[role] === undefined && (role !== 'head' || chainId !== undefined)) return read
    const step = base(body, record)
    // The final review would retire the feature reviewer before it reads: the head finishes once that review is in.
    if (step.tool === 'relay_finish' && !chainOf(kit, chainId)?.sessions.some(session => typeof session.featureReview === 'string' && session.retiredAt != null)) {
      return { text: 'waiting for the feature review', delay: 2500 }
    }
    return step
  }
  model.delay = 200
  const started = await startChain(kit, [feature('F001')])
  chainId = started.chainId
  const delivered = await waitFor(() => ['awaiting_acceptance', 'done', 'paused'].includes(chainOf(kit, chainId)?.status) && chainOf(kit, chainId), 'the delivery', 140000)
  check(delivered?.review?.outcome === 'passed', 'the final review passed', { status: delivered?.status, review: delivered?.review, pausedBy: delivered?.pausedBy })
  for (const role of ['head', 'feature reviewer', 'final reviewer']) {
    const text = got[role]
    log(role, 'got', text?.length ?? 'nothing')
    check(text !== undefined, `the ${role} read the file`)
    if (text === undefined) continue
    check(text.includes(MIDDLE), `the ${role} sees line 300`, { length: text.length })
    equal(text.length, baseline?.length, `the ${role} gets as many characters as the plain session`)
    check(text === baseline, `the ${role}'s read result is the plain session's, character for character`)
  }
}
