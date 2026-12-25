# Source verification

VinuSwap contracts on the VinuChain explorer (Blockscout, `https://mainnet.vinuexplorer.org`,
API `/api/v2`). This doc gives the git commit whose compile reproduces each
deployed runtime, the solc standard-JSON inputs, and what is verified on the
explorer.

**Explorer status (read 2026-12-23T03:46Z by `explorer.ts`, recorded in `verification/explorer-status.json` → `readAt`; [#65](https://github.com/VinuChain/VinuSwap-Backend/pull/65)'s submissions 2026-12-22 15:50 UTC, recorded in [`verification/explorer-submissions.json`](verification/explorer-submissions.json)):**

- **7 contracts are fully verified**: every contract that reproduces exactly
  (metadata hash included). With the owner's approval they were submitted on
  2026-12-22 at 15:50 UTC through the explorer's standard-JSON endpoint, with
  the inputs `reproduce.ts` writes to the gitignored
  `cache/owner-actions/verification/`, each pinned by `standardInputKeccak`
  (`verification/explorer-submissions.json` records each request, input hash and response):
  NoDiscount, OverridableFeeManager, TieredDiscount #2 and the NFTDescriptor
  library were unverified before; Controller, SwapRouter and
  NonfungiblePositionManager had been *partially* verified by someone else
  (2026-04-13 and 2026-06-18) and were upgraded to full matches; the explorer
  keeps those earlier dates as their `verifiedAt` in `explorer-status.json`, so
  only the other four show 2026-12-22.
- **3 contracts are partially verified**, by those earlier submissions:
  VinuSwapFactory `0xd74d…3EEe`, NonfungibleTokenPositionDescriptor `0xCA04…e4B5` and
  VinuSwapQuoter `0xEed6…E65C`. No source in git reproduces their metadata
  hash (below), so a full match isn't possible from this repo.
- **12 legacy-generation contracts are unverified.** None reproduces exactly; see
  the legacy table. They were not submitted, because the approval covers exact
  reproductions only.

Re-check at any time with `npx ts-node --transpile-only scripts/owner-actions/explorer.ts`
(HTTP GET only; exits 1 if an exact reproduction isn't fully verified). It rewrites the snapshot: see [Refreshing the snapshot](#refreshing-the-snapshot).

Results: [`verification/results.json`](verification/results.json). It holds the
commit SHA, verdict, byte-diff ranges, live and built CBOR metadata, immutable
values and constructor arguments for each contract: 7 exact, 12 partial and 3
mismatch, 22 in all. `reproduce.ts` writes the Standard JSON inputs to the
gitignored `cache/owner-actions/verification/<address>-<Contract>.standard-input.json`,
one per exact or partial contract (19), and `results.json` pins each file's
keccak (`standardInputKeccak`), so a regenerated input can be checked byte for
byte. They are not committed: they are verbatim compiler input, and the older
`NFTDescriptor.sol` carries a lowercase address in a comment that the repo's
docs address guard (`test/deployment-records.spec.ts`) rightly rejects in
`docs/`. None is written for the three mismatching factories, because it would
fail any verifier; `results.json` still records the closest attempt.

Reproduce with:

```
npx ts-node --transpile-only scripts/owner-actions/reproduce.ts
```

It uses solc `v0.7.6+commit.7338295f` (the hardhat compiler cache for the
current platform, or `SOLC=<path>`), and
node_modules as locked at every candidate commit: `@openzeppelin/contracts` 3.4.2,
`@uniswap/v3-core` 1.0.1, `@uniswap/lib` 4.0.1-alpha and `base64-sol` 1.1.0.
`ALT_PKGS_DIR` optionally points at `npm pack`ed alternatives. The script reads the
chain with `eth_getCode` and `eth_getTransactionByHash` only.

## Why the rest can't be fully verified from git

1. **No verifier was wired up.** `hardhat.config.ts` defines the `vinu` network but
   no `etherscan.customChains` or Blockscout endpoint for chain 207, so
   `hardhat verify` can't target the explorer.
2. **HEAD doesn't reproduce the deployments.**
   - `Controller.sol` (daf4c76, 2026-06-07) and `TieredDiscount.sol` (b05e56c,
     2026-06-05) changed after deployment.
   - HEAD `PoolAddress.sol` pins `POOL_INIT_CODE_HASH = 0xabbb…ea3f`, the hash of a
     clean local build.
   - The deployed periphery embeds a different hash per generation:
     `0xe8b8…596e` (current), `0x2112…052e` (legacy 1) and `0x874b…8164` (legacy 2).
     **None of these values was ever committed.** The values pinned in history are
     `0xe34f…` (upstream Uniswap), `0x7f43…`, `0x66d2…`, `0x4fbe…` and `0xabbb…`. So a verifier fed HEAD, or any commit
     as-is, fails for Router, NFPM, Quoter and Descriptor.
3. **Some sources at deploy time weren't the committed files.** The deployed
   factories embed pool creation code whose metadata hash no commit reproduces
   (below). The twelve partial matches also show the deploy-time sources differed
   from git in non-code ways.

## Results

`exact` means the full runtime matches, metadata included. `partial` means the
executable is byte-identical once immutables are filled in from the live code,
but the trailing CBOR metadata hash differs. Blockscout and Sourcify call this a
partial match. `mismatch` means bytes differ inside the executable code.

### Current generation (deployed 2024-12-05, source commit `cfba163336`, "Unified pool deployment and initialization.", 2024-11-30)

| Contract | Address | Verdict | Notes |
|---|---|---|---|
| Controller | `0x47fF80713b1d66DdA47237AB374F3080E2075528` | **exact** | constructor args 192 B (`[0xA529…B93a]`, `[1000]`) |
| SwapRouter | `0x48f450475a8b501A7480C1Fd02935a7327F713Ad` | **exact**\* | 12 immutables, args = factory, WVC |
| NonfungiblePositionManager | `0xF699ec0764741f66F81068665eFFAeefA3c6037a` | **exact**\* | runs = 1 |
| NFTDescriptor (library) | `0x5F8B62BB7C255196bF58CabD62B7b37B0C1c20d1` | **exact** | bytes 1–20 are the library's own address (`PUSH20` call guard) |
| TieredDiscount #2 | `0xE86FA507cb7E4E16DA7377baf70845D0016F65E3` | **exact** | args 480 B (token, thresholds, discounts) |
| NoDiscount | `0xb96178F0517A4E2268B85a76ccFeA7E8382Ca1be` | **exact** | |
| OverridableFeeManager | `0xA15770c5692646667c195446996e1fE9D210374c` | **exact** | args = NoDiscount address |
| VinuSwapQuoter | `0xEed635Fa2343355d9bA726C379F2B5dEa70fE65C` | partial\* | metadata IPFS live `d3bc6f0e…44f8` vs built `41116afb…d9d3` |
| NonfungibleTokenPositionDescriptor | `0xCA04dFDEE5778f6c23a7BdBa46A8D95F5094e4B5` | partial\* | links NFTDescriptor `0x5F8B…20d1`. Metadata live `5c20da53…6f42` vs built `9f63b672…05f3`. |
| VinuSwapFactory | `0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe` | **mismatch, 32 B** | see "Not reproducible" |

\* Built from `cfba163` with exactly one line changed:
`contracts/periphery/libraries/PoolAddress.sol` gets
`POOL_INIT_CODE_HASH = 0xe8b892178c932bab07f2a26456a3a5e2c79d3301113659dc834ca80e3ea3596e`.
The standard-JSON inputs contain that patched file, so verify with them and not
with a checkout. The exact metadata matches for Router and NFPM prove this was
the only edit to `PoolAddress.sol` at deploy time.

### Legacy generations (2024-06-28 and 2024-09-04, best commit `d6e3f1ed78`, "Added main_scripts.", 2024-07-10; `bfeac98` gives the same result)

| Contract | Address | Verdict |
|---|---|---|
| TieredDiscount #1 | `0x58818859dD0179498c530f549270F40fEB48579E` | partial |
| Legacy Controller | `0x4bC45A5db58d4535FaF668F392035407d2a14E76` | partial |
| Legacy-1 SwapRouter | `0xdd9fE9159221f02FE24d0D325D865220714E19f9` | partial (init hash `0x21129fe2…052e` patched in) |
| Legacy-1 NFTDescriptor | `0x017866C5d015a3dA4E997940E6B20c32B66F9eD7` | partial |
| Legacy-1 NonfungibleTokenPositionDescriptor | `0x749a4ae26eA2B656321fE299c87f94Fa25703741` | partial (init hash `0x2112…` patched in) |
| Legacy-1 NonfungiblePositionManager | `0xdF6894C78D729A8cFa09574A41f5F0835629B33c` | partial (init hash `0x2112…` patched in) |
| Legacy-1 VinuSwapQuoter | `0x6767A6c094C66Aab096e4f2E0d6ab9592458eC79` | partial (init hash `0x2112…` patched in) |
| Legacy-2 SwapRouter | `0xadcc675ed0D1848B0809Ffd30dEb69A7cA758260` | partial (init hash `0x874bcfe4…8164` patched in) |
| Legacy-2 NonfungiblePositionManager | `0xa2Bb7D3ccc2E0C8827cf5f5225FB5474d99ADa2A` | partial (init hash `0x874b…` patched in) |
| Legacy-2 VinuSwapQuoter | `0x6998580Bf1979Cb4eD881a93678B97717d54cA51` | partial (init hash `0x874b…` patched in) |
| Legacy VinuSwapFactory 1 | `0x822F75e07E54C7168C7b962fC5155c77A91b5939` | **mismatch, 32 B** |
| Legacy-2 VinuSwapFactory | `0x9070A6cf592C2602A5d1DA35fc656577f42454C5` | **mismatch, 32 B** |

The script reads each "patched in" hash out of the live bytecode, at the offset
where the committed constant sits in the build, and recompiles with it.

For the legacy builds the cause is the whole build environment, not one file.
`TieredDiscount.sol` and `NFTDescriptor.sol` are identical in git at `d6e3f1e`
and `cfba163`. The December 2024 builds match exactly, yet the June 2024 builds
of the same sources carry different metadata hashes.

These variants were tried and don't explain the difference: LF line endings
(git stores every source CRLF), `evmVersion` petersburg and berlin besides
solc 0.7.6's default istanbul, and the `@openzeppelin/contracts` 3.4.0, 3.4.1 and
3.4.2 `-solc-0.7` builds (with `ALT_PKGS_DIR`). Each is a `VARIANTS` entry in
`reproduce.ts`, and every attempt is listed per contract under `attempts` in
`results.json`.
Some deploy-time difference in sources or settings was never recorded.
Executable code is identical in every case.

## Not reproducible: the three factories

The executable differs from the build in exactly **32 bytes, runtime offsets
24,372–24,403**, in all three factories. That range sits inside the
`VinuSwapPool` creation code the factory embeds for `CREATE2`, which starts at
runtime offset 1,383 and is 23,032 bytes long. Within it, the differing bytes are
pool-relative 22,989–23,020: the pool's own CBOR `ipfs` metadata hash. Every other
byte of the embedded pool and of the factory's executable code is identical. The
factory's own trailing CBOR metadata differs as well (`metadataMatch: false` for
all three in `results.json`), which follows: the factory's metadata hashes its
source tree, and that tree includes the pool sources.

| Factory | Live embedded pool metadata hash | Built (`cfba163` / `d6e3f1e`) | keccak(pool init code), live | keccak(pool init code), built |
|---|---|---|---|---|
| `0xd74d…3EEe` (current) | `a4aaf5fc5adb6922ca8379647454b1488274444ca220f6f78ee48818dfa75a6a` | `ce742a13acb2a0dbe7c8e6a2571099e5e0abb22dffd0a10b1f638b332aef395e` | `0xe8b892178c932bab07f2a26456a3a5e2c79d3301113659dc834ca80e3ea3596e` | `0xabbbd0d15b71abfbaad4b7a124f1070d10b298946137a0f9178c1a8d09b9ea3f` |
| `0x822F…5939` (legacy 1) | differs (see `results.json`) | same as above | `0x21129fe2f5e0814a1bf0c6f700d9bdb92a673e24e7e0ca8d2ac85eb94362052e` | `0xabbb…ea3f` |
| `0x9070…54C5` (legacy 2) | differs | same as above | `0x874bcfe44dae21f829cadfec2e5f9ad62e3b7c1f3a8d32f3c244a297fe608164` | `0xabbb…ea3f` |

This is why each generation's pools sit at addresses that only that generation's
periphery can derive. It also explains the `0xabbb…` "local build" value in
`docs/deployments/vinuchain-207.json`: it is the committed sources' pool init code
hash.

**Which files?** For the current generation, three builds don't match exactly:
the factory (through the pool), Quoter and Descriptor. The only sources common
to all three, and absent from every exact match, are:

```
contracts/core/interfaces/IVinuSwapPool.sol
contracts/core/interfaces/IVinuSwapPoolActions.sol
contracts/core/interfaces/IVinuSwapPoolEvents.sol
```

The Descriptor's mismatch alone proves less than the other two. `reproduce.ts` always
builds the two position descriptors (current and Legacy-1) with `settings.libraries`,
which is itself part of the metadata, while the repo's deploy scripts link the library
at deploy time. So both were also built without that setting on 2026-12-25, at every
candidate commit and with every variant `reproduce.ts` has (line endings, EVM version,
OpenZeppelin package). Neither matched: as committed, the metadata hashes start
`81e681bd255c` (live `5c20da53`) and `0d7298b4e1bf` (live `15343bd7`). The script and its
full output are [on #39](https://github.com/VinuChain/VinuSwap-Backend/issues/39#issuecomment-8064080235).
The factory and Quoter, which link no library, still single out these
three files on their own, plus `TickBitmap.sol` from the `@uniswap/v3-core` 1.0.1
package, which a deploy tree is unlikely to have edited.

The three interface files haven't changed in git since 2023-08. So the 2024-12 deploy tree
very likely had uncommitted, non-code edits (comments or NatSpec) to them. The
original text can't be recovered from the chain, because metadata records only
a hash. An exact factory verification would need those files or the original
`build-info`, if the deployer still has `artifacts/build-info/*.json` from
2024-12-05.

## How the exact ones were verified

Per contract, `POST /api/v2/smart-contracts/<address>/verification/via/standard-input`
with compiler `v0.7.6+commit.7338295f`, contract name `<source path>:<Name>` (for
example `contracts/periphery/Controller.sol:Controller`), `constructorArgs` from
`results.json`, the license as the explorer's code (`mit` or `gnu_gpl_v2`), and the matching
`cache/owner-actions/verification/*.standard-input.json` from `reproduce.ts`
(its keccak equal to `standardInputKeccak`). The descriptors' inputs already carry
`settings.libraries` (`NFTDescriptor` at the address in the tables above). The
same fields work in the explorer UI (Verify & Publish → "Solidity (Standard JSON
input)").

The factories' 32-byte difference sits in the embedded pool's metadata, and the
explorer already accepted the current factory as a partial match, so its
verifier treats nested CBOR as metadata. An exact match for the partial and
mismatching contracts needs the deploy-time sources or `build-info`; that is
tracked in [#39](https://github.com/VinuChain/VinuSwap-Backend/issues/39).

## Verifying a new contract

`reproduce.ts` covers only the 22 contracts above. For a new deployment, take the
standard JSON from the Hardhat build you deployed, before you compile anything else:

1. `artifacts/<source path>/<Name>.dbg.json` names the contract's `buildInfo` file.
   Save that file's `input` object as its own JSON file: it is the standard-JSON
   input. The compiler version is the same file's `solcLongVersion` with a `v` in
   front. If the contract links libraries, add their deployed addresses to the input
   under `settings.libraries`. That gives a partial match at best: the addresses are
   part of the metadata, so its hash differs from the deployed one. The repo's deploy
   scripts link `NFTDescriptor` at deploy time, so expect a partial match for the
   position descriptor they deploy.
2. Submit it on the explorer's Verify & Publish page, or through the API route
   [above](#how-the-exact-ones-were-verified). The API takes a multipart form:
   `files[0]` (the input file), `compiler_version`, `contract_name`
   (`<source path>:<Name>`), `constructor_args` (the ABI-encoded constructor
   arguments) and `license_type` (the explorer's code, such as `mit` or `gnu_gpl_v2`).
3. Check the result. The API answers "Smart-contract verification started" before it
   has verified anything. A minute later,
   `GET /api/v2/smart-contracts/<address>` must show `is_fully_verified: true`, or
   `is_partially_verified: true` where only a partial match is possible.

`LimitOrderSettlement` has its input committed already, with the compiler version and
contract name beside it: the `input` object in
[`LimitOrderSettlement.standard-input.json`](../limit-orders/LimitOrderSettlement.standard-input.json).

## Refreshing the snapshot

`explorer.ts` rewrites `verification/explorer-status.json` with a new `readAt`. When you
commit that, also update the same facts where they are repeated: `provenanceMethod` in
[`vinuchain-207.json`](../deployments/vinuchain-207.json) (read date, counts and contract
names, which `test/deployment-records.spec.ts` compares with the snapshot), the status
at the top of this page, and the count of fully verified contracts in
[`README.md`](README.md).
