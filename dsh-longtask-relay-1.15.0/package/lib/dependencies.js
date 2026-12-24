/**
 * GitHub #124 2.6: a "dependsOn" that can never be met. A feature that names an id the list does not have, or that waits for
 * one that waits for it, is never due: its head goes idle without a word, its group never opens. engine.js holds the
 * freeze of such a list, and refuses to append such a feature; engine-cluster.js refuses such a plan.
 * @module dependencies
 */

/**
 * The shortest way from `start` back to itself.
 * @param {Map<string, Array<string>>} edges - what each step waits for.
 * @param {string} start - where to begin.
 * @returns {Array<string>|null} the steps from `start` on, without the return; null when there is no way back.
 */
export function wayBack(edges, start) {
  const reachedFrom = new Map()
  for (const queue = [start]; queue.length > 0;) {
    const at = queue.shift()
    for (const next of edges.get(at) ?? []) {
      if (next === start) {
        const way = []
        for (let step = at; step !== start; step = reachedFrom.get(step)) way.unshift(step)
        return [start, ...way]
      }
      if (reachedFrom.has(next)) continue
      reachedFrom.set(next, at)
      queue.push(next)
    }
  }
  return null
}

const waitsFor = features => new Map(features.map(feature => [feature.id, Array.isArray(feature.dependsOn) ? feature.dependsOn : []]))

/**
 * Every "dependsOn" of a list that can never be met.
 * @param {Array<object>} features - the feature list.
 * @returns {Array<string>} one sentence for each; empty when the list has an order.
 */
export function dependencyProblems(features) {
  const edges = waitsFor(features)
  const problems = []
  const told = new Set()
  for (const [id, needs] of edges) {
    for (const need of needs) if (!edges.has(need)) problems.push(`${id} depends on ${need}, which is not in the list`)
    const cycle = told.has(id) ? null : wayBack(edges, id)
    if (cycle === null) continue
    for (const step of cycle) told.add(step)
    problems.push(`these wait for each other: ${[...cycle, id].join(' -> ')}`)
  }
  return problems
}

/**
 * Why such a list is refused, and what to do.
 * @param {Array<string>} problems - from `dependencyProblems`.
 * @returns {string} the refusal message.
 */
export function dependencyProblemsMessage(problems) {
  return `"dependsOn" that can never be met leaves a feature waiting for ever: ${problems.slice(0, 10).join('; ')}${problems.length > 10 ? `; and ${problems.length - 10} more` : ''}.`
    + ' Name ids of this list, in an order that ends (two features that need each other are one feature, or one of them goes first). Then try again.'
}

/**
 * Tells which dependencies of a list can never be met.
 * @param {Array<object>} features - the feature list.
 * @returns {(id: string, need: string) => boolean} whether feature `id` waits for `need` in vain.
 */
export function neverMet(features) {
  const edges = waitsFor(features)
  // `need` waits for `id` in turn exactly when, with `id` waiting for `need` alone, there is a way back.
  return (id, need) => !edges.has(need) || wayBack(new Map([...edges, [id, [need]]]), id) !== null
}
