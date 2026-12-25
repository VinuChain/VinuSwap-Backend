// Decides whether this Hardhat run loads hardhat-tracer (#121). hardhat.config.ts loads the plugin only when the
// command line asks for tracing: one of hardhat-tracer 3.4's own flags (as Hardhat spells them on the command line)
// or one of its own tasks. Otherwise the plugin isn't loaded at all.
//
// Why: even switched off (--disabletracer), the plugin's VM hooks made the full test suite take 2.6-2.9x as long
// (throwaway run 51804265627: 516 s and 636 s with the plugin, 201 s and 218 s without, same 848/27/0).
//
// The default is safe: a missing flag, or a misspelled one, loads nothing (and Hardhat rejects a flag it doesn't
// know, HH305). There is no environment switch, so nothing set in a CI environment can turn it on. The CI test
// shards also check, from inside the test process, that the plugin was not loaded (.github/scripts/shard-reporter.js).
'use strict'

// hardhat-tracer 3.4.0 adds these to `test` and `node` (dist/src/utils/task-helpers.js addCliParams). Hardhat's
// command line spells a camelCase parameter in kebab case (traceError is --trace-error). --nocompile is the plugin's
// too, but it doesn't ask for tracing; without the plugin Hardhat rejects it, so `--no-compile` is the one to use.
const TRACER_FLAGS = [
  '--v',
  '--vv',
  '--vvv',
  '--vvvv',
  '--trace',
  '--fulltrace',
  '--full-trace',
  '--trace-error',
  '--fulltrace-error',
  '--full-trace-error',
  '--gascost',
  '--opcodes',
  '--print',
  // Loads the plugin switched off, for a spec that turns it on inline (hre.tracer.enabled = true).
  '--disabletracer',
]

// The plugin's own tasks (dist/src/tasks): `npx hardhat trace --hash 0x...` and the decoders.
const TRACER_TASKS = ['trace', 'tracecall', 'tracedecode', 'decode', 'decodelog']

// argv: the Hardhat process's arguments after the node binary and script (process.argv.slice(2)).
function tracerRequested(argv) {
  return argv.some((a) => TRACER_FLAGS.includes(a.split('=')[0]) || TRACER_TASKS.includes(a))
}

module.exports = { TRACER_FLAGS, TRACER_TASKS, tracerRequested }
