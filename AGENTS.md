# Working on VinuSwap-Backend

## This repo is public

Anyone can read its PRs, issues, comments, commit messages and files, and an
edit or a force-push doesn't remove what was already published. So nothing you
write here may include:

- internal account, provider or tool-instance names, or usage and quota limits
- who approved internal work, internal thread ids, or local file paths
- production details: credentials, access levels, hosting or database setup,
  or a weakness that isn't fixed yet

Record a review by model, commit and verdict, for example "Codex review:
<model>, head <sha>, approve". Record a negative verdict as it is. If a review
didn't run, write "did not run" and name the review that replaced it, if one
did. Leave out any reason that concerns accounts, usage or approvals. Send
private details to whoever gave you the task, not to GitHub. If a requirement
comes from a private fact, state the requirement only.

Give squash merges an explicit subject and body. The default body copies every
commit message on the branch into `main`.

## Checks

CI (`.github/workflows/test.yml`) splits the tests over several jobs, and the
first one also runs the static checks. `Compile & test` passes only if every job
passed and every test file ran in exactly one of them. To run the same checks
locally:

```sh
npm ci
npx hardhat compile
npm test
npm run audit:prod-known-residual
node --test .github/scripts/test-shards.test.js
npx tsc --noEmit -p .                    # needs the types that compile generates
npx hardhat size-contracts               # the pool factory and NFPM are close to 24,576 bytes
node scripts/check_periphery_purity.js   # vendored periphery must match upstream
```

`npm test` skips the limit-order tests that need the live chain.
`.github/workflows/fork-tests.yml` runs those on PRs that touch what they test.

Start with `README.md` for how this fork differs from Uniswap v3, and
`docs/OWNERSHIP.md` for who controls what.
