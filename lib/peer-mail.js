/**
 * Review of 1.15.0 (H15): messages between the DSH processes of one computer (the desktop app and `dsh web` on the
 * same data). Each relayd reads the box named after its claim instance (lib/owner.js); a message is a file written
 * beside the box's entries and renamed into place, read once and removed. A request waits for the answer the other
 * relayd posts back, or gives up after its time.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** How often a relayd reads its box. */
export const PEER_MAIL = { pollMs: 500 }

/**
 * Open the box of one relayd.
 * @param {{ dir: string, instance: string, handle: (body: object) => unknown, warn: (message: string) => void }} options
 *   - dir: the boxes of every relayd; instance: this relayd's; handle: answers a request (a throw is sent back as the error).
 * @returns {{ send: (to: string, body: object) => void, request: (to: string, body: object, options?: { timeoutMs?: number }) => Promise<unknown>, close: () => void }}
 */
export function createPeerMail({ dir, instance, handle, warn }) {
  const own = join(dir, instance)
  mkdirSync(own, { recursive: true })
  /** @type {Map<string, (reply: object) => void>} */
  const waiting = new Map()
  let closed = false
  const post = (to, message) => {
    const box = join(dir, to)
    mkdirSync(box, { recursive: true })
    const name = `${Date.now()}-${randomUUID()}.json`
    writeFileSync(join(box, `${name}.tmp`), JSON.stringify(message))
    renameSync(join(box, `${name}.tmp`), join(box, name))
  }
  const answer = (message) => {
    void Promise.resolve()
      .then(() => handle(message.body))
      .then(result => ({ result: result ?? null }), error => ({ error: error instanceof Error ? error.message : String(error) }))
      .then((reply) => {
        if (message.id === undefined || closed) return
        try {
          post(message.from, { replyTo: message.id, ...reply })
        } catch (error) {
          warn(`could not answer another DSH: ${error instanceof Error ? error.message : String(error)}`)
        }
      })
  }
  const poll = () => {
    if (closed) return
    let names
    try {
      names = readdirSync(own).filter(name => name.endsWith('.json')).sort()
    } catch {
      return
    }
    for (const name of names) {
      const path = join(own, name)
      let message
      try { message = JSON.parse(readFileSync(path, 'utf8')) } catch { message = undefined }
      rmSync(path, { force: true })
      if (message === undefined || message === null) continue
      if (message.replyTo !== undefined) {
        const settle = waiting.get(message.replyTo)
        waiting.delete(message.replyTo)
        settle?.(message)
      } else {
        answer(message)
      }
    }
  }
  const timer = setInterval(poll, PEER_MAIL.pollMs)
  timer.unref?.()
  return {
    send(to, body) {
      post(to, { from: instance, body })
    },
    request(to, body, { timeoutMs = 60_000 } = {}) {
      const id = randomUUID()
      return new Promise((resolve, reject) => {
        const late = setTimeout(() => {
          waiting.delete(id)
          reject(new Error('另一个 DSH 没有回应'))
        }, timeoutMs)
        late.unref?.()
        waiting.set(id, (reply) => {
          clearTimeout(late)
          if (reply.error !== undefined) reject(new Error(reply.error))
          else resolve(reply.result)
        })
        try {
          post(to, { id, from: instance, body })
        } catch (error) {
          clearTimeout(late)
          waiting.delete(id)
          reject(error)
        }
      })
    },
    close() {
      closed = true
      clearInterval(timer)
      for (const settle of waiting.values()) settle({ error: '本 DSH 的插件已停止' })
      waiting.clear()
      rmSync(own, { recursive: true, force: true })
    },
  }
}
