// Tests written for a human pressing launch import this: a plan the plugin would launch by itself
// (`maybeAutoLaunch`) waits for the test's own launchCluster instead. A test of the automatic launch calls
// `autoLaunch.call(engine, chainId)`, or sets `engine.maybeAutoLaunch = autoLaunch`.
import { RelayEngine } from '../lib/engine.js'

export const autoLaunch = RelayEngine.prototype.maybeAutoLaunch
RelayEngine.prototype.maybeAutoLaunch = async () => false
