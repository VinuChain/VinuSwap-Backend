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
<model>, head <sha>, approve". If a review didn't happen, write "did not run"
and leave out why. Send private details to whoever gave you the task, not to
GitHub. If a requirement comes from a private fact, state the requirement only.

Give squash merges an explicit subject and body. The default body copies every
commit message on the branch into `main`.

## Checks

CI (`.github/workflows/test.yml`) runs these on every PR, in this order:

```sh
npm ci
npm run audit:prod-known-residual
npx hardhat compile
npx tsc --noEmit -p .                    # needs the types that compile generates
npx hardhat size-contracts               # the pool factory and NFPM are close to 24,576 bytes
node scripts/check_periphery_purity.js   # vendored periphery must match upstream
npm test
```

Start with `README.md` for how this fork differs from Uniswap v3, and
`docs/OWNERSHIP.md` for who controls what.
