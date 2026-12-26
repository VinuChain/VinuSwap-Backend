# Working on VinuSwap-Backend

## This repo is public

Anyone can read its PRs, issues, comments, commit messages and files, and an
edit or a force-push doesn't remove what was already published. So nothing you
write here may include:

- internal account, provider or tool-instance names (model and product names
  are fine), or AI usage limits
- who approved internal work, internal thread ids, or paths on your machine
- credentials
- production details that aren't already public: access levels, hosting or
  database setup, or an unfixed weakness in something live

Record a review by model, commit and verdict, for example "Codex review:
<model>, head <sha>, approve". Record a negative verdict as it is. If a review
didn't run or didn't finish, write "did not run" or "did not finish", and name
the review that replaced it, if one did. Write "pending" for one still to come.
Leave out any reason that concerns accounts, usage or approvals.

Send private details, but never credentials, to whoever gave you the task, not
to GitHub. If a requirement comes from a private fact, state the requirement
only.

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
npx hardhat size-contracts               # only prints; `npm test` enforces the size limit
node scripts/check_periphery_purity.js
```

- The pool factory and NFPM are within about 300 bytes of the 24,576-byte limit.
- The purity check fails if the vendored periphery differs from upstream, or if
  a source of the deployed contracts changes: the pool, factory, NFPM, router,
  quoter and the others in the script's `PINNED_FINGERPRINTS`. It doesn't check
  what changed in the four files in `EXPECTED_DIVERGENT`.
- CI also fails on a leftover `.only`, which `npm test` allows locally.
- `npm test` skips the limit-order tests that need the live chain.
  `.github/workflows/fork-tests.yml` runs those on PRs that touch what they
  test. They aren't part of `Compile & test`, so check their result separately.

Start with `README.md` for how this fork differs from Uniswap v3, and
`docs/OWNERSHIP.md` for who controls what.
