/**
 * L16: the Feishu app secret, the webhook address (it carries a token, GitHub #36) and the notification command (it
 * often carries a token too) live in the Host's credential service (`ctx.credentials`), under fixed references, never
 * in the profile patch. The engine keeps the value in memory (engine.config) for the code that sends; the panel reads
 * it back masked (lib/remote.js SECRET_SET) and a masked value sent back keeps the stored value.
 * A Host that mounts no credential service keeps the old behaviour: the value stays in the plugin's config.
 */
import { changedConfig, resolveConfig } from './config.js'

/** Setting -> the credential reference (an environment-variable name) its value is stored under. */
export const CREDENTIAL_REFS = Object.freeze({
  feishuAppSecret: 'LONGTASK_RELAY_FEISHU_APP_SECRET',
  notifyWebhook: 'LONGTASK_RELAY_NOTIFY_WEBHOOK',
  notifyCommand: 'LONGTASK_RELAY_NOTIFY_COMMAND',
})
export const CREDENTIAL_KEYS = Object.freeze(Object.keys(CREDENTIAL_REFS))

/** The Host's credential service, when it mounts one. */
export const credentialsOf = ctx => {
  const service = ctx?.get?.('credentials')
  return typeof service?.set === 'function' && typeof service?.resolve === 'function' ? service : undefined
}

/**
 * Store what a save sends for each credential setting: '' removes it, any other text replaces it.
 * @param {object} credentials - the credential service.
 * @param {object} values - setting -> new value; settings left out are not touched.
 */
export async function storeCredentials(credentials, values) {
  for (const [key, value] of Object.entries(values)) {
    const ref = CREDENTIAL_REFS[key]
    if (ref === undefined || typeof value !== 'string') continue
    if (value === '') await credentials.unset(ref)
    else await credentials.set(ref, value)
  }
}

/**
 * At start: a value an older version wrote into the profile patch moves into the credential service and leaves the
 * patch (the plugin reloads once then); otherwise the stored values are read into engine.config. A change made to them
 * elsewhere (DSH's own settings) is read again when the service announces it.
 * @param {object} ctx - plugin context.
 * @param {object} engine - relay engine.
 * @returns {Promise<{ migrated: Array<string> }>} the settings moved out of the patch.
 */
export async function loadCredentials(ctx, engine) {
  const credentials = credentialsOf(ctx)
  if (credentials === undefined) return { migrated: [] }
  const editor = ctx.get('configEditor')
  const entry = editor?.entries?.().find(candidate => candidate.options?.id === 'longtask-relay')
  const row = entry?.options?.config ?? {}
  const plaintext = Object.fromEntries(CREDENTIAL_KEYS.filter(key => typeof row[key] === 'string' && row[key] !== '').map(key => [key, row[key]]))
  const migrated = Object.keys(plaintext)
  if (migrated.length > 0) await storeCredentials(credentials, plaintext)
  for (const key of CREDENTIAL_KEYS) {
    if (key in plaintext) continue
    const stored = (await credentials.resolve(CREDENTIAL_REFS[key]))?.value
    if (typeof stored === 'string' && stored !== '') engine.config[key] = stored
  }
  if (migrated.length > 0 && entry !== undefined) {
    // The patch loses the plaintext (and the defaults an older version wrote beside it): the plugin reloads once.
    await editor.edit(entry, current => changedConfig(resolveConfig(current), CREDENTIAL_KEYS))
    engine.info?.(`settings: moved ${migrated.join(', ')} out of the profile patch into the credential service`)
  }
  return { migrated }
}

/**
 * Read a credential again when the service says it changed.
 * @param {object} ctx - plugin context.
 * @param {object} engine - relay engine.
 * @returns {() => void} stop listening.
 */
export function watchCredentials(ctx, engine) {
  return ctx.on('credentials/reference-updated', (ref) => {
    const key = CREDENTIAL_KEYS.find(name => CREDENTIAL_REFS[name] === String(ref))
    const credentials = credentialsOf(ctx)
    if (key === undefined || credentials === undefined) return
    void credentials.resolve(CREDENTIAL_REFS[key]).then((stored) => {
      engine.config[key] = typeof stored?.value === 'string' ? stored.value : ''
      engine.statusCache = null
    }, error => engine.warn(`could not read the credential of ${key}: ${error instanceof Error ? error.message : String(error)}`))
  })
}
