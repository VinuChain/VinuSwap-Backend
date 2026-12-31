// Runs the specs listed below, which don't use Hardhat, in plain Mocha:
//
//   npm run test:node -- test/deployment-records.spec.ts
//
// `hardhat test` first loads Hardhat, hardhat.config.ts and every plugin, and by default compiles the contracts, which
// takes far longer than these specs do. This uses the same ts-node (transpile only; CI type-checks with `tsc`), the
// Mocha Hardhat uses and its 40 s timeout. It doesn't load .env or Hardhat's chai matchers. CI still runs every spec
// through Hardhat.
const fs = require("fs");
const Module = require("module");
const path = require("path");

// Before adding a spec, check that neither it nor any process it starts uses Hardhat.
const SPECS = [
  "test/deployment-records.spec.ts",
  "test/limit-orders/rpc-proxy.spec.ts",
  "test/limit-orders/strict-rpc.spec.ts",
  "test/owner-actions/holder.spec.ts",
  "test/owner-actions/states.spec.ts",
];
const REPO = path.join(__dirname, "..");

const files = process.argv.slice(2);
const refused = files.filter((file) => !SPECS.includes(path.relative(REPO, path.resolve(file)).replaceAll(path.sep, "/")));
if (files.length === 0 || refused.length > 0) {
  if (refused.length > 0) console.error(`Not a spec this can run: ${refused.join(", ")}. Use npm test -- <spec> instead.`);
  console.error(`Usage: npm run test:node -- <spec> [more specs]\nSpecs:\n  ${SPECS.join("\n  ")}`);
  process.exit(1);
}

const hardhatDir = path.dirname(require.resolve("hardhat/package.json"));
const Mocha = require(require.resolve("mocha", { paths: [hardhatDir] }));

// If a listed spec imports Hardhat, stop: it would run here without compiling first and could test stale artifacts. This
// doesn't cover processes a spec starts.
const load = Module._load;
Module._load = function (request, ...rest) {
  if (/^(hardhat|@nomicfoundation\/hardhat-|@nomiclabs\/hardhat-)/.test(request)) {
    throw new Error(`This spec loads ${request}, so it needs Hardhat: npm test -- ${files.join(" ")}`);
  }
  return load.call(this, request, ...rest);
};

// holder.spec.ts puts its temporary files here. Otherwise only a compile creates it.
fs.mkdirSync(path.join(REPO, "cache"), { recursive: true });

process.env.TS_NODE_FILES ??= "true"; // as Hardhat sets it
require("ts-node/register/transpile-only");

const mocha = new Mocha({ timeout: 40000, forbidOnly: !!process.env.CI });
files.forEach((file) => mocha.addFile(path.resolve(file)));
const runner = mocha.run((failures) => {
  if (runner.total === 0) console.error("No tests ran");
  process.exit(failures || runner.total === 0 ? 1 : 0); // like Hardhat's CLI, even with a handle left open
});
