// H05 (gate-5): DSH restarts during the final run that follows a passed final review; after the restart nobody opens a
// session. The plugin runs the final run again by itself and the chain settles (waits for the person's acceptance), or,
// if that run fails, goes back to work with the head told. (1.15.0: the chain stood in review with no to-do.)
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { auditLines, chainOf, feature, playChain, startChain } from '../lib.mjs'

export const sources = ['H05']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: true, requireHumanFinish: true, goalRoundsPerHandoff: 200 }
export const timeout = 150

// verifyFull runs long while the flag is there: the host stops in the middle of it. The flag lies outside the workspace,
// so setting it changes no code the review judged.
const flagOf = kit => join(kit.ws, '..', 'restart-final.flag')
const slow = kit => `const { existsSync } = require('node:fs'); if (existsSync(${JSON.stringify(flagOf(kit))})) setTimeout(() => {}, 60000)\n`

export const phases = [
  async (kit) => {
    const { check, waitFor } = kit
    writeFileSync(join(kit.ws, 'slow.js'), slow(kit))
    let chainId
    playChain(kit, () => ({ chainId }))
    kit.model.delay = 200
    const started = await startChain(kit, [feature('F001'), feature('F002')], { root: { verifyFull: 'node slow.js' } })
    chainId = started.chainId
    // Slow after the trial run at the freeze: the final run comes only after the review passed.
    check(await waitFor(() => chainOf(kit, chainId)?.greenBeforeWork != null, 'the trial run after the freeze', 60000), 'the list is frozen')
    writeFileSync(flagOf(kit), 'x')
    check(await waitFor(() => chainOf(kit, chainId)?.status === 'reviewing', 'the final review', 90000), 'the final review opens')
    const passed = await waitFor(() => chainOf(kit, chainId)?.review?.outcome === 'passed', 'the review passes', 60000)
    check(passed, 'the final review passed', chainOf(kit, chainId)?.review)
    await new Promise(resolve => setTimeout(resolve, 3000))
    check(chainOf(kit, chainId)?.status === 'reviewing', 'the final run is going on when the host stops', chainOf(kit, chainId)?.status)
    // The run going on already read the flag; the one the next host starts at once must not.
    rmSync(flagOf(kit))
    kit.save({ chainId })
  },
  async (kit) => {
    const { check, waitFor, log } = kit
    const { chainId } = kit.load()
    playChain(kit, () => ({ chainId }))
    const settled = await waitFor(() => ['awaiting_acceptance', 'done'].includes(chainOf(kit, chainId)?.status), 'the final run runs again', 60000)
    const chain = chainOf(kit, chainId)
    check(settled, 'the final run runs again by itself and the delivery waits for the person', { status: chain?.status, pausedBy: chain?.pausedBy, lastError: chain?.lastError, audit: auditLines(kit, chainId, 400).slice(-10) })
    check(chain?.review?.outcome === 'passed', 'the review is not asked again', chain?.review?.outcome)
    log('audit', auditLines(kit, chainId, 400).slice(-12).map(line => line.split(' ')[0]).join(' '))
  },
]
