// F26: finishVerified remembers the complete workspace fingerprint in fullFailures; fullFailureStandsAsync must compare
// that same complete fingerprint, so a remembered timed-out verifyFull still stands when ignored inputs exist and only
// stops standing when an ignored input (or tracked content) really changes.
import assert from 'node:assert/strict'
import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { feature, file, world } from './group-world.mjs'
import { completeContentMapAsync, fingerprintOf } from '../../lib/verify.js'

test('F26 a remembered verifyFull failure stands under the complete fingerprint with ignored inputs and stops when an ignored input changes', async () => {
  const command = 'node -e "process.exit(1)"'
  const w = world({ features: [feature('F1', file('a/x.js'))], root: { verifyFull: command } })
  try {
    writeFileSync(join(w.cwd, '.gitignore'), '.relay/\nruns.log\n.env\n')
    writeFileSync(join(w.cwd, '.env'), 'TOKEN=1\n')
    writeFileSync(join(w.cwd, 'runs.log'), 'run output\n')
    const chain = w.store.readChain(w.chainId)
    const complete = fingerprintOf(await completeContentMapAsync(chain.cwd, w.store.truthDir))
    const work = await w.engine.workFingerprintAsync(chain, w.store)
    assert.notEqual(complete, work, 'the complete fingerprint differs from the delivered-code work fingerprint when an ignored input exists')
    const wanted = w.engine.commandsOf(w.chainId, w.store.readFeatures(w.chainId), undefined).commands.filter(entry => entry.features.length > 0 || entry.full === true).map(entry => entry.command)
    const environment = w.engine.verifyEnvironmentDigest(chain, wanted)
    w.engine.fullFailures.set(w.chainId, { command, fingerprint: complete, environment, timeoutSeconds: w.engine.timeoutOf(chain), timedOut: true, at: Date.now() })
    const stood = await w.engine.fullFailureStandsAsync(chain, w.store)
    assert.equal(stood?.timedOut, true, 'the remembered timeout stands although workFingerprintAsync alone would never match')
    // Run products do not move the complete fingerprint (F01 leaves them out), so the timeout still stands.
    writeFileSync(join(w.cwd, 'runs.log'), 'more run output that changed size\n')
    assert.equal((await w.engine.fullFailureStandsAsync(chain, w.store))?.timedOut, true, 'runtime output alone does not invalidate the remembered timeout')
    // An ignored input that changed does move it: the remembered failure no longer stands.
    writeFileSync(join(w.cwd, '.env'), 'TOKEN=changed-and-longer\n')
    assert.equal(await w.engine.fullFailureStandsAsync(chain, w.store), null, 'a changed ignored input invalidates the remembered timeout')
    // Restore the ignored input; the original complete fingerprint matches again (same content size may differ in mtime,
    // so record the restored code's complete fingerprint instead of assuming the old mark).
    writeFileSync(join(w.cwd, '.env'), 'TOKEN=2\n')
    const restored = fingerprintOf(await completeContentMapAsync(chain.cwd, w.store.truthDir))
    w.engine.fullFailures.set(w.chainId, { command, fingerprint: restored, environment, timeoutSeconds: w.engine.timeoutOf(chain), timedOut: true, at: Date.now() })
    assert.equal((await w.engine.fullFailureStandsAsync(chain, w.store))?.timedOut, true)
    // F26: the execution environment digest is part of the remembered failure: changing verifySandbox invalidates it,
    // restoring the environment makes the same code stand again.
    const sandboxBefore = w.engine.config.verifySandbox === true
    w.engine.config.verifySandbox = !sandboxBefore
    assert.notEqual(w.engine.verifyEnvironmentDigest(chain, wanted), environment, 'the execution environment digest changed')
    assert.equal(await w.engine.fullFailureStandsAsync(chain, w.store), null, 'a changed execution environment invalidates the remembered timeout')
    w.engine.config.verifySandbox = sandboxBefore
    assert.equal((await w.engine.fullFailureStandsAsync(chain, w.store))?.timedOut, true, 'restoring the environment makes the remembered timeout stand again')
    appendFileSync(join(w.cwd, 'a/x.js'), '// changed tracked code\n')
    assert.equal(await w.engine.fullFailureStandsAsync(chain, w.store), null, 'changed tracked code invalidates the remembered timeout')
  } finally {
    w.engine.dispose()
  }
})
