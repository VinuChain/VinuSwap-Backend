// Runs spec files that don't use Hardhat in plain Mocha:
//
//   npm run test:node -- test/deployment-records.spec.ts
//
// `hardhat test` first loads Hardhat, hardhat.config.ts and every plugin, and by default compiles the contracts, which
// takes far longer than these specs do. Everything else is as under Hardhat: the same ts-node (transpile only; CI
// type-checks with `tsc`), the Mocha Hardhat uses and its 40 s timeout. CI still runs every spec through Hardhat.
const Module = require("module");
const path = require("path");

const files = process.argv.slice(2);
if (files.length === 0 || files.some((file) => !file.endsWith(".spec.ts"))) {
  console.error("Usage: npm run test:node -- <file.spec.ts> [more files]");
  process.exit(1);
}

const hardhatDir = path.dirname(require.resolve("hardhat/package.json"));
const Mocha = require(require.resolve("mocha", { paths: [hardhatDir] }));

// A spec that uses Hardhat would start it here without compiling first, and could test stale artifacts.
const load = Module._load;
Module._load = function (request, ...rest) {
  if (/^(hardhat|@nomicfoundation\/hardhat-|@nomiclabs\/hardhat-)/.test(request)) {
    throw new Error(`This spec loads ${request}, so it needs Hardhat: npm test -- ${files.join(" ")}`);
  }
  return load.call(this, request, ...rest);
};

process.env.TS_NODE_FILES ??= "true"; // as Hardhat sets it
require("ts-node/register/transpile-only");

const mocha = new Mocha({ timeout: 40000, forbidOnly: !!process.env.CI });
files.forEach((file) => mocha.addFile(path.resolve(file)));
const runner = mocha.run((failures) => {
  if (runner.total === 0) console.error("No tests ran");
  process.exit(failures || runner.total === 0 ? 1 : 0); // like Hardhat's CLI, even with a handle left open
});
