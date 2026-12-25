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
  // Starts the plugin switched off. Alone it leaves verbosity at 0, so nothing prints even after a spec sets
  // hre.tracer.enabled = true: pair it with a verbosity flag (--trace --disabletracer).
  '--disabletracer',
]

// The plugin's own tasks (dist/src/tasks): `npx hardhat trace --hash 0x...` and the decoders.
const TRACER_TASKS = ['trace', 'tracecall', 'tracedecode', 'decode', 'decodelog']

// Hardhat 2.26's global options that take a value (internal/core/params/hardhat-params.js, isFlag: false).
const GLOBAL_VALUE_OPTIONS = ['--network', '--config', '--max-memory', '--tsconfig']

// The task name, found the way Hardhat's ArgumentsParser.parseHardhatArguments finds it: the first argument that
// isn't an option, after skipping each global option's value. A task word anywhere else (`--grep trace`) is a value.
function taskName(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) return argv[i]
    if (GLOBAL_VALUE_OPTIONS.includes(argv[i])) i++
  }
  return undefined
}

// argv: the Hardhat process's arguments after the node binary and script (process.argv.slice(2)). Hardhat has no
// --flag=value form, so only the exact spelling counts (Hardhat rejects `--print=json`).
function tracerRequested(argv) {
  return argv.some((a) => TRACER_FLAGS.includes(a)) || TRACER_TASKS.includes(taskName(argv))
}

module.exports = { TRACER_FLAGS, TRACER_TASKS, tracerRequested }
