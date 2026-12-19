// Tests take temporary directories from here instead of node:os, so that everything one test
// process creates sits under a single root that is removed when the process exits.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir as osTmpdir } from 'node:os'
import { join } from 'node:path'

let root

export function tmpdir() {
  if (!root) {
    root = mkdtempSync(join(osTmpdir(), 'relay-test-'))
    process.on('exit', () => {
      try { rmSync(root, { recursive: true, force: true }) } catch {}
    })
  }
  return root
}
