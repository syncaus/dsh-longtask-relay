/**
 * One human ask can surface twice: the pending verify proposal itself and a
 * worker's "approve the proposal" blocker. Such a blocker only points at a
 * proposal the same worker made, so lists, counts and cards should not count
 * it as a second item.
 */

/**
 * Whether a worker session's blocker is only guidance to approve one of its
 * own pending verify proposals.
 * @param {object} session - chain session entry carrying `sessionId` and `blocker`.
 * @param {Array<{ id: string, by?: string }>} proposals - pending verify proposals.
 * @returns {boolean} true when the blocker duplicates a pending proposal.
 */
export function isProposalGuidanceBlocker(session, proposals) {
  const blocker = session?.blocker
  if (blocker === null || blocker === undefined) return false
  if (blocker.kind !== 'external' && blocker.kind !== 'decision') return false
  const action = typeof blocker.action === 'string' ? blocker.action : ''
  if (action === '' || !/(批准|同意|approve)/i.test(action)) return false
  if (!/(提案|proposal|验证|verify|命令)/i.test(action)) return false
  const mine = (Array.isArray(proposals) ? proposals : []).filter(proposal => proposal?.by === session.sessionId)
  if (mine.length === 0) return false
  return mine.some((proposal) => {
    const id = String(proposal.id ?? '')
    if (id === '') return false
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(^|[^A-Za-z0-9_])${escaped}([^A-Za-z0-9_]|$)`).test(action)
  })
}
