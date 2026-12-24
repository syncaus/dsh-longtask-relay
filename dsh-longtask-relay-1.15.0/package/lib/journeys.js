/**
 * GitHub #123: user journeys. A list where every feature is proven on its own can still leave a new user stuck half
 * way: a journey is a feature that walks the product as one kind of user, from an account that has done nothing, and
 * its "dependsOn" names the features it passes through. engine.js holds the freeze of a list whose pages no journey
 * walks; the reviews are told what was proven only on seeded data or against a mock, so the journey walks that part.
 * @module journeys
 */

const PAGE_FILE = /\.(?:vue|svelte|tsx|jsx|wxml|html?)$/i
const PAGE_FOLDER = /(?:^|\/)(?:pages|views|screens|components)(?:\/|$)/i
/** A client of the project named by its folder ("apps/mobile/"); only at the front: "apps/server/src/modules/admin" is not one. */
const CLIENT_FOLDER = /^(?:(?:apps|packages)\/)?(?:mobile|admin|web|h5|frontend|client|miniprogram)(?:\/|$)/i
const NOT_A_PAGE = /^docs?\/|(?:^|\/)(?:tests?|__tests__|e2e|scripts)(?:\/|$)/i

const text = value => (typeof value === 'string' ? value.trim() : '')

/**
 * Whether a feature changes what a user sees, by the files it names.
 * @param {{ files?: Array<string> }} feature - the feature.
 * @returns {boolean} false also when it names no files: that cannot be told.
 */
export function changesPages(feature) {
  return (Array.isArray(feature?.files) ? feature.files : [])
    .map(file => String(file).replace(/\\/g, '/').replace(/^\.\//, ''))
    .some(file => !NOT_A_PAGE.test(file) && (PAGE_FILE.test(file) || PAGE_FOLDER.test(file) || CLIENT_FOLDER.test(file)))
}

/**
 * The features that change pages, are walked by no journey and do not say why.
 * @param {Array<object>} features - the feature list.
 * @returns {Array<string>} their ids.
 */
export function unwalkedPages(features) {
  const walked = new Set(features.filter(feature => text(feature?.journey).length > 0).flatMap(feature => feature.dependsOn ?? []))
  return features
    .filter(feature => changesPages(feature) && text(feature.journey).length === 0 && text(feature.noJourney).length === 0 && !walked.has(feature.id))
    .map(feature => String(feature.id))
}

/**
 * Why a list with unwalked pages is refused, and what to do.
 * @param {Array<string>} ids - the features no journey walks.
 * @returns {string} the refusal message.
 */
export function unwalkedPagesMessage(ids) {
  return `these features change pages, but no user journey passes through them: ${ids.slice(0, 20).join(', ')}${ids.length > 20 ? ` and ${ids.length - 20} more` : ''}.`
    + ' Add a feature per kind of user with "journey": "<who>" (a new buyer, an admin): its acceptance walks the pages from an account that has done nothing, step by step, to the result the user sees;'
    + ' "dependsOn" names every feature it passes through; its verify never writes for the user what they do themselves on the way.'
    + ' A page no user walks to (a wording fix, say) says why in "noJourney". Then checkpoint again.'
}

/**
 * What a feature review's match says its tests stood on, or what is wrong with it.
 * @param {unknown} setup - the reviewer's answer.
 * @param {object} feature - the feature judged.
 * @returns {string|null} the problem, or null.
 */
export function setupProblem(setup, feature) {
  if (!['real', 'seeded'].includes(setup?.data) || !['real', 'mocked'].includes(setup?.peer)) {
    return 'a match verdict needs setup: { data: "real" | "seeded", peer: "real" | "mocked", note }: whether what its tests start from was written straight to the store, and whether the other half inside this project is a mock'
  }
  if (!stoodIn(setup)) return null
  if (text(setup.note).length === 0) return 'setup.note: say what was seeded or mocked, and what is therefore not proven'
  return text(feature?.journey).length === 0 ? null
    : 'a journey proven on data written for its user, or against a mock of this project\'s own other half, was not walked: give it mismatch. Data other people make (a catalogue, another user\'s post) and a mocked third party count as real'
}

/** Whether something stood in for the real thing. */
export function stoodIn(setup) {
  return setup?.data === 'seeded' || setup?.peer === 'mocked'
}

/** How many stand-ins a review is given to look at. */
const STAND_INS_MAX = 20

/**
 * One line per feature proven only on a stand-in, for the review that has to look at that part; a mock first: it is
 * where the two halves disagree unseen.
 * @param {Array<{ id: string, setup: object }>} entries - the features and their reviewers' answers.
 * @returns {Array<string>} prompt lines.
 */
export function standInLines(entries) {
  return [
    ...[...entries].sort((a, b) => Number(b.setup.peer === 'mocked') - Number(a.setup.peer === 'mocked')).slice(0, STAND_INS_MAX).map(({ id, setup }) => `  - ${id} (${[setup.data === 'seeded' ? 'seeded data' : '', setup.peer === 'mocked' ? 'mocked other half' : ''].filter(Boolean).join(', ')}): ${text(setup.note).slice(0, 300)}`),
    ...(entries.length > STAND_INS_MAX ? [`  - and ${entries.length - STAND_INS_MAX} more`] : []),
  ]
}
