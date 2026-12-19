import { createHash } from 'node:crypto'

// Bind the click to the command, its uses and the script versions the user saw.
// Only send digests back from the browser, even for very large command lists.
export function commandRef(chainId, item) {
  return createHash('sha256').update(JSON.stringify([chainId, item.command, item.uses, item.scripts])).digest('hex')
}
