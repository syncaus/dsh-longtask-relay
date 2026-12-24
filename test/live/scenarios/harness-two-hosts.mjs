// The harness itself: two hosts run at once over the same DSH_HOME (the desktop app and `dsh web` side by side), each
// with the plugin, and can wait for each other.
export const hosts = 2
export const timeout = 90

export default async (kit) => {
  const { check, hostIndex } = kit
  check(typeof kit.panel('listChains')?.chains !== 'undefined', `host ${hostIndex}: the panel's relay service answers`)
  kit.signal(`up-${hostIndex}`)
  const other = hostIndex === 1 ? 2 : 1
  check(await kit.waitSignal(`up-${other}`, 60000), `host ${hostIndex} sees host ${other} up`)
}
