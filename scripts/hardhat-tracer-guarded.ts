// Loads hardhat-tracer with its provider start guarded (issue #72). Import this instead of "hardhat-tracer".
//
// hardhat-tracer 3.4.0 starts the Hardhat network provider inside extendEnvironment (src/extend/hre.ts) without
// awaiting it and with no .catch. Starting the provider reads every file in artifacts/build-info, so one truncated
// file (left by a Hardhat process killed mid-write) rejects that promise unhandled and Node exits before any task
// runs, `hardhat clean` included.
//
// The guard wraps provider.init() only while hardhat-tracer's extender runs: it registers one extender before the
// plugin's and one after it, and Hardhat runs extenders in registration order. If the tracer's start fails, the
// guard prints the cause and a fix, and hands the tracer a promise that never settles, so the tracer stays off for
// this run. Hardhat keeps the rejected start promise, so a task that needs the network still fails with the same
// error through Hardhat's own error handling, and a task that doesn't (`hardhat clean`) runs.
//
// The tracer creates its switch only once that start resolves, but its provider wrapper calls switch.enable() before
// every traced request (`--trace` turns tracing on when the task starts). A traced eth_call sent before the start
// resolves, or after it failed, throws "Cannot read properties of undefined (reading 'enable')" instead of reaching
// the provider. The second extender therefore installs a no-op switch, which the tracer replaces with its real one
// once the provider starts and keeps if the start fails.
import { extendEnvironment } from 'hardhat/config'
import type {} from 'hardhat-tracer' // its type augmentations (hre.tracer, config.tracer); the plugin itself loads below

type Init = () => Promise<unknown>
let original: Init | undefined

extendEnvironment((hre) => {
  const provider = hre.network.provider as unknown as { init?: Init }
  if (typeof provider.init !== 'function') return
  original = provider.init
  provider.init = function (this: unknown) {
    return original!.call(this).catch((e: unknown) => {
      hre.tracer.enabled = false
      console.error(
        `hardhat-tracer is off for this run: the Hardhat network provider failed to start: ${(e as Error)?.message ?? e}\n` +
          'If a file in artifacts/build-info is corrupt, run `npx hardhat clean` and compile again.'
      )
      return new Promise(() => {})
    })
  }
})

// eslint-disable-next-line @typescript-eslint/no-var-requires
require('hardhat-tracer')

extendEnvironment((hre) => {
  const provider = hre.network.provider as unknown as { init?: Init }
  if (original) provider.init = original
  original = undefined
  const tracer = hre.tracer as { switch?: unknown }
  if (tracer.switch === undefined) tracer.switch = { verboseEnabled: false, enable: async () => {}, disable: async () => {} }
})
