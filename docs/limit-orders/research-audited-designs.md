# Audited limit-order designs: UniswapX vs 1inch Limit Order Protocol v4

Research for VinuChain/VinuSwap-Backend#26 (keeper-filled limit orders). Primary
sources only: official source at pinned commits, official docs, published audit
reports. Read on 2026-12-24.

**Pinned sources**

| Source | Ref | Commit |
|---|---|---|
| `Uniswap/UniswapX` | `main` | `4003bedfe781d125d9eadfb92ef98b06aae14321` |
| `Uniswap/permit2` | `main` | `a9f1e5cd88aa4899b027861837498353857a1f50` |
| `1inch/limit-order-protocol` | tag `4.3.4` | `7da29889efa2e635611e1caf60f85f595ff7f05f` |
| `1inch/solidity-utils` (ECDSA, dep of LOP) | tag `6.7.1` | `f0c0d3d0be448d6dcb02f8ccbb1b7ab4c1eb9e10` |
| `1inch/1inch-audits` | `master` | `5ae3c633ac190c3bfb6ce0693206890673b3a02b` |
| `OpenZeppelin/openzeppelin-contracts` (dep of LOP) | tag `v5.1.0` | `69c8def5f222ff96f2b5beff05dfba996368aa79` |
| `transmissions11/solmate` (UniswapX submodule) | submodule pin | `27545b09183a9852f7655535d3c56f1ca46f018d` |

The core 1inch files (`OrderMixin`, `OrderLib`, `AmountCalculatorLib`, `MakerTraitsLib`,
`SeriesEpochManager`) differ between the audited `4.0.0` tag (`c8be9c67`) and `4.3.4` only in these ways:

- the pragma, 0.8.23 → 0.8.30, in every file except `MakerTraitsLib`;
- `OrderMixin`'s imports of `OnlyWethReceiver` and `PermitAndCall`, moved to `@1inch/solidity-utils/contracts/mixins/`;
- a removed `solhint-disable-line` comment in `OrderMixin`;
- two NatSpec wording fixes, in `OrderMixin._fill` and `OrderLib.hash`;
- an added `OrderLib.hashMemory` helper;
- a refactor in `MakerTraitsLib` that moves `isExpired`'s expiry extraction into a new `getExpirationTime`.

I checked this line by line with `gh api repos/1inch/limit-order-protocol/compare/4.0.0...4.3.4`. That comparison
covers 1inch's own sources only. The dependencies changed too: `4.0.0` uses `@1inch/solidity-utils` 3.8.2 and OZ 5.0.1,
while `4.3.4` uses 6.7.1 and OZ 5.1.0 (`package.json` at each tag). The audits of `4.0.0` do not cover those newer
dependency versions. The 1inch README warns that `master` is
unaudited and points to tags `4.3.2` / `4.0.0` ([in-readme]).

**Conventions.** "p.N" means the PDF page index, where the cover is p.1. I checked each
citation with `pdftotext -f N -l N`. Some reports print different footer numbers (Cantina,
Hexens, Pessimistic); those printed numbers are not used. ABDK reports list their scope
commits only as hyperlinks on the scope bullets. I read those links from the PDFs' link
annotations: they are absent from `pdftotext` output.

**Scope.** This file makes no claims about deployed bytecode on any chain. Every code claim is
about source at the pinned commits. Statements derived from code rather than stated by a
source are marked "inference".

## Comparison table

| Topic | UniswapX (`LimitOrderReactor`, Dutch reactors) | 1inch LOP v4 (`OrderMixin`) |
|---|---|---|
| Transport | EIP-712 off-chain order. Uniswap's API serves it ([ux-doc-mainnet]) | EIP-712 off-chain order. 1inch Orderbook API or any channel ([in-doc-orderbook]; [oz-lop41] p.6) |
| Filling | Permissionless. Optional exclusivity window ([ux-doc-permissionless]) | Permissionless unless `allowedSender` is set ([in-fill] L284) |
| Escrow | None. Permit2 pulls the input at fill time ([ux-limit] L35-L44) | None. `transferFrom` on the maker at fill time ([in-fill] L358-L376) |
| Limit price | Exact `OutputToken.amount` per output ([ux-structs] L37-L41) | `makingAmount`/`takingAmount` ratio ([in-iorder] L14-L23) |
| Expiry | `OrderInfo.deadline`, checked by Permit2 ([p2-st] L60) | uint40 `expiration` in `makerTraits` ([in-maker] L83-L86) |
| Replay key | Permit2 unordered nonce bitmap per swapper ([p2-st] L142-L156) | Bit invalidator (single-fill) or remaining-amount per order hash ([in-fill] L338-L342) |
| Domain | `Permit2` name, chainId, Permit2 address ([p2-eip712] L15-L35) | `"1inch Limit Order Protocol"`, `"4"`, chainId, LOP address ([in-lop] L32; [oz-eip712] L37-L38, L88-L90) |
| Cancel | `invalidateUnorderedNonces(wordPos, mask)` ([p2-st] L130-L134) | `cancelOrder`, `cancelOrders`, `bitsInvalidateForOrder`, `increaseEpoch`/`advanceEpoch` |
| Partial fill | No. Nonce is spent on the first fill ([ux-p2lib] L10-L27) | Yes, if traits allow. Taking amount rounds up ([in-amt] L20-L27) |
| Output check | Reactor delivers each output after the callback: an ERC-20 `transferFrom` from the filler, or, for a native output, a transfer from the reactor's own balance, which the filler funded ([ux-base] L106-L129; [ux-currency] L36-L52) | On the ordinary ERC-20 path, the contract `transferFrom`s the taking amount from the taker after the taker interaction. With WETH as the taker asset, it can take `msg.value` instead, and it can deliver native ETH to the maker's receiver when the maker asks to unwrap ([in-fill] L386-L425) |
| Reentrancy | OZ `ReentrancyGuard` on all 4 entry points ([ux-base] L18, L31-L88) | No guard. Invalidation is written before the transfers and interaction hooks ([in-fill] L338-L342). An earlier maker-permit call is covered by a separate `ReentrancyDetected` check ([in-fill] L175-L188) |
| Privileged | `Owned` (solmate, one-step) sets the fee controller. Fee ≤ 5 bps ([ux-fees] L30, L103-L107) | OZ `Ownable` (one-step) can `pause`/`unpause` fills. Added in `3169ea4` (Jan 2024) ([in-lop] L31-L58) |
| ERC-1271 | Yes, via Permit2 `SignatureVerification` ([p2-sigver] L42-L45) | Yes, `fillContractOrder*` ([in-fill] L222-L239) |
| Solidity | `^0.8.0`, built with 0.8.30. Permit2 is pinned to 0.8.17 | 0.8.30, OZ 5.1.0 (`^0.8.20`) |

---

## A. UniswapX

### A1. Placement and transport
- Swappers sign an off-chain order. The reactor pulls input with Permit2 `permitWitnessTransferFrom`, using the order as the witness ([ux-limit] L35-L44; [ux-readme] L17-L22).
- Orders are "broadcast publicly and can be filled by anyone acting as a filler" ([ux-doc-overview]). Fillers poll `GET https://api.uniswap.org/v2/orders?orderStatus=open&chainId=…`. The endpoint returns at most the last 50 orders, with a limit of 4 RPS. Mainnet limit orders come from `https://api.uniswap.org/v2/limit-orders` ([ux-doc-mainnet]; [ux-doc-permissionless]).
- In production, Ethereum limit orders settle through `ExclusiveDutchOrderReactor` using the original `Dutch` format. `LimitOrderReactor` is "not used" by the Uniswap API or interface ([ux-doc-arch]).
- Filling is permissionless. Exclusivity is soft: a non-exclusive filler can fill inside the window by paying `exclusivityOverrideBps` more output (100 bps on mainnet today), or for nobody if the value is 0 ([ux-doc-mainnet]; [ux-excl] L56-L98).

### A2. Order struct
- `OrderInfo{reactor, swapper, nonce, deadline, additionalValidationContract, additionalValidationData}` ([ux-structs] L10-L26). The EIP-712 type string is in [ux-orderinfo] L8-L9.
- `InputToken{token, amount, maxAmount}` and `OutputToken{token, amount, recipient}`. Each output names its own recipient ([ux-structs] L29-L41). `LimitOrder{info, input, outputs[]}` ([ux-limitlib] L8-L15).
- The limit price is the exact output `amount`s, which are signed. There is no fee field in the order: protocol fees are injected at fill time ([ux-fees] L41-L98).

### A3. Replay protection
- Permit2 nonce: `wordPos = nonce >> 8`, `bit = 1 << uint8(nonce)`. The bit is flipped with XOR and the call reverts `InvalidNonce` if it was already set ([p2-st] L142-L156). The nonce is `order.info.nonce` ([ux-p2lib] L10-L18).
- The signature covers the Permit2 domain: `EIP712Domain(string name,uint256 chainId,address verifyingContract)`, name `Permit2`, rebuilt if the chainId changes ([p2-eip712] L15-L35). The order commits to `info.reactor`, and the reactor rejects orders where `address(this) != info.reactor` ([ux-resolved] L13-L16; comment at [ux-structs] L11-L14).
- ABDK CVF-18: sharing the Permit2 nonce space with other Permit2 apps can collide. Uniswap accepted the risk ([ux-abdk-v1] p.17).

### A4. Cancellation
- On-chain only: Permit2 `invalidateUnorderedNonces(uint256 wordPos, uint256 mask)` ORs the mask into the caller's bitmap ([p2-st] L130-L134; [p2-ist] L129-L133).
- The contracts have no off-chain cancel. Cancel and fill race on-chain: whichever transaction lands first wins, because both touch the same nonce bit (inference from [p2-st] L150-L156).

### A5. Partial fills
- None. `transferDetails.requestedAmount = input.amount` and the nonce is spent on the first use ([ux-p2lib] L21-L27; [p2-st] L58-L67). OpenZeppelin confirms that Permit2 SignatureTransfer permits are single-use ([oz-lop434] L-02).

### A6. Fill execution and the output check
- Flow: `_resolve` → `_prepare` (inject fees, `validate`, pull input to `msg.sender`) → optional `reactorCallback(resolvedOrders, data)` on `msg.sender` → `_fill` ([ux-base] L31-L102).
- `_fill` calls `transferFill(output.recipient, output.amount)` for every output, then emits `Fill` ([ux-base] L106-L120). For ERC-20 that is `safeTransferFrom(msg.sender, recipient, amount)`, pulled from the filler ([ux-currency] L36-L44). The fill reverts if the filler did not approve or hold enough. There is no balance-delta check.
- Leftover ETH in the reactor is swept to the current `msg.sender` ([ux-base] L123-L128). ABDK CVF-2 noted that this includes ETH left by others ([ux-abdk-v1] p.11).
- Reentrancy: `nonReentrant` on `execute`, `executeWithCallback`, `executeBatch` and `executeBatchWithCallback` ([ux-base] L31, L44, L55, L74).
- Callback risk (OZ M-01, acknowledged): after the callback the filler has no control. A malicious or ERC-777 output token can re-enter the swapper's code during `transferFrom` and burn the filler's gas ([oz-ux] p.8).
- Fee-on-transfer: the reactor sends exactly `output.amount` from the filler, so a fee-on-transfer output token delivers less to the recipient (inference from [ux-currency] L41-L42). No UniswapX audit finding addresses this for the reactor. ABDK CVF-7 raised transfer-fee tokens only for the sample executor's `claimTokens` ([ux-abdk-v1] p.13).

### A7. Failure handling
- Expired: Permit2 reverts `SignatureExpired` ([p2-st] L60). Over-request: `InvalidAmount` ([p2-st] L61). Reused nonce: `InvalidNonce` ([p2-st] L155). Missing approval or balance: `safeTransferFrom` reverts.
- One bad order reverts the whole batch, and a swapper can trigger this on purpose with a reverting `additionalValidationContract`. Cantina 3.2.2, acknowledged ([cantina-ux] p.6).

### A8. Filler incentives
- The filler keeps the spread between the signed outputs and their own execution cost. Dutch decay lowers outputs or raises inputs over time, and exclusivity gives the RFQ winner first rights ([oz-ux] p.6; [ux-doc-overview]).
- Rounding favours the swapper. `linearDecay` takes `mulDivDown` of the delta, so decaying outputs round up and decaying inputs round down ([ux-decay] L66-L84). The override uses `mulDivUp` ([ux-excl] L77). Inconsistent rounding was Cantina 3.3.3, fixed ([cantina-ux] p.8).
- There is no keeper-fee field. The filler's pay is implicit in the price.

### A9. Privileged roles
- `ProtocolFees is Owned` (solmate). `transferOwnership` is single-step with no zero check ([ux-fees] L4, L13; [solmate-owned] L39-L43).
- The owner can only `setProtocolFeeController` ([ux-fees] L103-L107). Each fee is capped at `MAX_FEE_BPS = 5` of the matching token value, and fees are extra outputs paid by the filler ([ux-fees] L30, L69-L91). The swapper's maximum spend is bounded by the signed permit amount ([p2-st] L61).
- No pause, no upgrade. A bad fee controller can DoS every fill (OZ L-02; Cantina 3.3.5, both acknowledged) ([oz-ux] p.10; [cantina-ux] p.9).
- Cantina 3.1.1 (High, fixed): fees could be charged on both input and output. The current code reverts `InputAndOutputFees` ([cantina-ux] p.5; [ux-fees] L74, L82).

### A10. ERC-1271 and malleability
- Permit2 `verify`: if `claimedSigner.code.length == 0` it uses `ecrecover` with 65-byte or EIP-2098 64-byte signatures and rejects `address(0)`. Otherwise it calls `isValidSignature` ([p2-sigver] L21-L46).
- There is no low-s check. Malleability cannot cause replay because replay is keyed on the nonce bit, not on the signature (inference from [p2-st] L63-L65).
- V2 cosigner bypass via `ecrecover → 0` (Cantina 3.2.1, Medium) is fixed. `CosignerLib.verify` now reverts if `signer == address(0)` ([cantina-ux] p.5; [ux-cosigner] L13-L17).

### A11. Audits

| Auditor | Date | Scope | Findings relevant here |
|---|---|---|---|
| ABDK | 17 Jul 2023 (cover p.1; changelog p.5: draft 12.07.23, release 17.07.23) | See ABDK scope below | CVF-2 ETH sweep (p.11), CVF-7 transfer-fee tokens (p.13), CVF-18 nonce sharing (p.17) ([ux-abdk-v1]) |
| ABDK | Cover p.1 says "27th July 2023". Changelog p.3 dates all three versions 28.07.23 | See ABDK scope below | 3 major, 1 moderate, 2 minor, all marked FIXED (TOC p.1) ([ux-abdk-v11]) |
| OpenZeppelin | 28 Aug 2023 | commit `7c5e359` (p.4) | M-01 callback gas grief (ack, p.8), M-02 6900-gas native transfer (fixed, p.9), L-02 fee-controller DoS (p.10), L-03 zero-duration Dutch favours filler (fixed) ([oz-ux]) |
| Cantina (Spearbit) | 8 May 2024 | commit `abd7a0b0` (V2 Dutch) (p.4) | H double fee (fixed, p.5), M cosigner `ecrecover` 0 (fixed, p.5), M batch DoS (ack, p.6), L rounding (fixed, p.8) ([cantina-ux]) |
| ChainSecurity (Permit2) | 18 Nov 2022 | `e3e496f` → `9681052` (p.5) | M approve race (accepted, §5.1 p.11). H Permit2Lib uint160 truncation (fixed, §6.1 p.12) ([p2-cs]) |
| ABDK (Permit2) | 16 Nov 2022 (cover p.1; changelog p.4, all 16.11.22) | See ABDK scope below | 59 findings, 48 fixed (p.8). Relevant ones listed below ([p2-abdk]) |

**ABDK scope (all three reports).** Each scope section names its code versions only as hyperlinked
bullets. No commit hash appears in the page text.
- **UniswapX v1** ([ux-abdk-v1] p.7). The bullets read "Original UniswapX Code", "UniswapX update" and
  "Code with Fixes". By link position they point to:
  - [commit `83e47f7`](https://github.com/Uniswap/UniswapX/commit/83e47f7f4d6be61c3a3f9ac9c3f161a8a7826f21) (7 Apr 2023, "feat: update solc to 0.8.19 (#127)");
  - [compare `83e47f7..87a6547`](https://github.com/Uniswap/UniswapX/compare/83e47f7..87a6547) (`87a6547` is "Improve process direct fill (#149)", 5 Jun 2023);
  - `github.com/Uniswap/gouda/pull/159`. `Uniswap/gouda` now resolves to `Uniswap/UniswapX`.
  - The file lists on p.7-8 cover `base/`, `interfaces/`, `lens/OrderQuoter.sol`, `lib/` (including `ExpectedBalanceLib.sol`, `Permit2Lib.sol`), `reactors/` (`BaseReactor`, `LimitOrderReactor`, `DutchLimitOrderReactor`, `ExclusiveDutchLimitOrderReactor`), `sample-executors/SwapRouter02Executor.sol` and `sample-validation-contracts/ExclusiveFillerValidation.sol`.
- **UniswapX v1.1** ([ux-abdk-v11] p.5). The bullets read "Original Code" and "Code with Fixes". They link to:
  - `github.com/Uniswap/uniswapx-fork/pull/1`. That repository returns 404 to `gh api`.
  - [commit `cf53fc7`](https://github.com/Uniswap/UniswapX/commit/cf53fc7dd48029a9189d26812d676a4ea9d08d6c) ("Update v1.1 (#179)", 26 Jul 2023).
  - Files: `interfaces/IReactorCallback.sol`, `IReactor.sol`, `lens/OrderQuoter.sol`, `lib/CurrencyLibrary.sol`, `ExpectedBalanceLib.sol`, `FillDataLib.sol`, `reactors/BaseReactor.sol`, `sample-executors/SwapRouter02Executor.sol`.
- **Permit2** ([p2-abdk] p.6). The bullets read "Original Repository" and "Fix Repository". They link to
  [`748ea14`](https://github.com/Uniswap/permit2/tree/748ea1439c74c85f98e19b89f4f194567f1b26b5) (24 Oct 2022) and
  [`16958a2`](https://github.com/Uniswap/permit2/tree/16958a2e1a87d18bf88a49e88727e9ccb0c4b295) (11 Nov 2022).
  The files are all of `src/` (EIP712, Permit2, SignatureTransfer, AllowanceTransfer, PermitHash, SignatureVerification, Allowance, Permit2Lib, interfaces).

The v1.1 scope included `ExpectedBalanceLib` ([ux-abdk-v11] p.5). The pinned code has no balance-check library and pulls outputs with `transferFrom` from the filler instead ([ux-currency] L36-L44).

**Permit2 ABDK findings relevant to nonce replay, signature verification or transfer amounts**
([p2-abdk]). All are marked FIXED.

| Finding | Page | Topic |
|---|---|---|
| CVF-26 (Critical) | p.9 | Unchecked `uint256 → uint160` cast of `amount` in `Permit2Lib`. Now safe-cast. Same issue as ChainSecurity 6.1 |
| CVF-3, CVF-4 (Major) | p.10 | `to == 0` sent funds to the spender, inconsistently between single and batch. Logic removed |
| CVF-10 (Major) | p.11 | Witness type-string separator was ambiguous. Made one parameter |
| CVF-12 (Moderate) | p.15 | Batch arrays of unequal length were silently truncated. Moved to nested structs |
| CVF-14 (Moderate) | p.16 | `permitBatch` checked and updated only the first permit's nonce. Now a nonce per token |
| CVF-20, CVF-30 (Moderate) | p.17 | Allowance-nonce overflow. Nonces widened |
| CVF-60 (Moderate) | p.17 | Relative `invalidateNonces` was front-runnable. Now takes an absolute nonce |
| CVF-29 (Minor) | p.22 | No signature-length check. Now 65 bytes or EIP-2098 64 bytes |

The pinned code shows the CVF-29 fix ([p2-sigver] L27-L38). None of the findings concern the
SignatureTransfer unordered-nonce bitmap that UniswapX uses ([p2-st] L142-L156).

### A12. Dependencies for chain 207 / solc 0.7.6
- Hard dependency on Permit2: the reactor stores `IPermit2 permit2` and calls it for every input ([ux-base] L24, L26-L28). The playbook requires Permit2 "at canonical address", deployed "via the canonical CREATE2 deployer" if absent ([ux-newchain] L118, L152). Both are absent on chain 207 (given).
- Compiler: reactors are `^0.8.0` ([ux-base] L2) and use custom errors, which need ≥ 0.8.4 (OZ L-01, [oz-ux] p.9-10). The repo builds with solc 0.8.30, `evm_version = "prague"` ([ux-foundry] L2-L3). Permit2 is pinned to `0.8.17` with `via_ir` ([p2-foundry] L2-L5; [p2-st] L2).
- Neither compiles under 0.7.6. The playbook notes that UniswapX (0.8.30) and Permit2 (0.8.17, via_ir) conflict in one Foundry project ([ux-newchain] L238).

---

## B. 1inch Limit Order Protocol v4

### B1. Placement and transport
- "Users create limit orders off-chain that can be filled on-chain. A limit order is a data structure signed according to EIP-712" ([in-readme] L26).
- Makers "expose their orders to takers via the Limit Orders API or by any other means" ([oz-lop41] p.6). "1inch publicly hosts standard limit orders off-chain" ([oz-lop4] p.5).
- The 1inch Orderbook API docs (v4.1) say: "Each order is cryptographically signed and remains off-chain until executed". "Anyone can fetch these signed orders using the 1inch Orderbook API to execute trades by submitting them on-chain", via `fillOrder`. The API lists a `POST` to "Include a limit order to the 1inch limit orders database" and `GET` order, event and active-order queries ([in-doc-orderbook]). The README's docs link (`docs.1inch.io/docs/limit-order-protocol/introduction/`) answers 301 to `business.1inch.com/portal/documentation/overview`. `portal.1inch.dev` did not resolve from this machine (curl exit 6).
- "Anyone is able to fill any valid order". An order can be made private with `allowedSender` (only the low 80 bits of the address are compared) ([oz-lop4] p.6; [in-maker] L64-L67; [in-fill] L284).

### B2. Order struct
- `Order{salt, maker, receiver, makerAsset, takerAsset, makingAmount, takingAmount, makerTraits}` ([in-iorder] L14-L23). EIP-712 typehash in [in-orderlib] L34-L45. `receiver == 0` means the maker ([in-orderlib] L95-L98).
- `makerTraits` (uint256) holds flags `NO_PARTIAL_FILLS`, `ALLOW_MULTIPLE_FILLS`, `PRE/POST_INTERACTION`, `NEED_CHECK_EPOCH_MANAGER`, `HAS_EXTENSION`, `USE_PERMIT2` and `UNWRAP_WETH`, plus uint80 allowed sender, uint40 expiration, uint40 nonce/epoch and uint40 series ([in-maker] L13-L27).
- Extensions (predicate, amount getters, interactions, permits) are bound to the order by requiring that the low 160 bits of `salt` equal `keccak256(extension)` ([in-orderlib] L175-L184).
- There is no fee field in the core order. Fees come from `FeeTaker`/`AmountGetterWithFee` extensions, and "the taker bears both fees" ([oz-lopfee] p.5).

### B3. Replay protection
- The invalidator is chosen by traits: `useBitInvalidator = !allowPartialFills || !allowMultipleFills` ([in-maker] L151-L153).
- **BitInvalidator** (per maker): slot `nonce >> 8`, bit `nonce & 0xff`. It reverts `BitInvalidatedOrder` if the bit is set, then sets it ([in-bit] L40-L46).
- **RemainingInvalidator** (per maker and order hash): stores `~remaining`. 0 means new, `type(uint256).max` means filled or cancelled ([in-rem] L51-L79). A fill writes `remains(remaining, making)` ([in-fill] L341).
- **Epochs**: the optional `NEED_CHECK_EPOCH_MANAGER` check requires `epoch[maker][series] == nonceOrEpoch`. It is incompatible with the bit invalidator ([in-fill] L286-L289; [in-epoch] L24-L48).
- Domain: OZ `EIP712("1inch Limit Order Protocol", "4")` ([in-lop] L32). OZ v5.1.0 hashes `name, version, block.chainid, address(this)` and rebuilds if either changes ([oz-eip712] L37-L38, L81-L90).
- Signatures are checked only on the first fill (`remaining == makingAmount`) ([in-fill] L171-L174, L233-L236). OZ warns that for multi-fill ERC-1271 orders, revoking the signature later does not stop further fills ([oz-lop41] p.7-8).

### B4. Cancellation
- `cancelOrder(makerTraits, orderHash)`: bit-invalidator orders get their nonce bit set, otherwise the hash is set to `fullyFilled` ([in-fill] L80-L88). Batch form: `cancelOrders` ([in-fill] L93-L100).
- `bitsInvalidateForOrder(makerTraits, additionalMask)` mass-invalidates bits ([in-fill] L105-L109). `increaseEpoch(series)` and `advanceEpoch(series, amount)` take `1 ≤ amount ≤ 255` ([in-epoch] L29-L42).
- Discrepancy: `description.md` says "up to 256 units" ([in-desc] L945), but the code reverts for `amount > 255` ([in-epoch] L35).
- Passing the wrong traits to `cancelOrder` "may result in the call having no effect" ([in-desc] L927-L931). OZ M-01 (fixed): the bit path emitted misleading `OrderCancelled` events, and now emits `BitInvalidatorUpdated` ([oz-lop41] p.9).
- Passive cancel: expiration or a predicate turning false ([in-desc] L920-L921). There is no off-chain cancel in the contracts. Cancel and fill race on-chain on the same storage slot (inference from [in-fill] L338-L342, L490-L497).

### B5. Partial fills and rounding
- Allowed when `NO_PARTIAL_FILLS` is clear, otherwise `PartialFillNotAllowed` ([in-fill] L334). Zero-amount swaps revert ([in-fill] L335).
- Without a getter, the price is linear. `getMakingAmount` rounds **down** (floor) and `getTakingAmount` rounds **up** (ceil), so both favour the maker ([in-amt] L9-L27; [in-orderlib] L111-L166).
- If the taker gives `takingAmount` and the computed making amount exceeds the remainder, it is clamped and the taking amount is recomputed ([in-fill] L314-L322).
- Taker slippage guard: `threshold` in `takerTraits` reverts `TakingAmountTooHigh`/`MakingAmountTooLow` ([in-fill] L304-L332; [in-taker] L12-L19).
- OZ: partial-fill orders that do not allow multiple fills use the bit invalidator, so "a malicious taker can fill 1 wei of such an order to effectively invalidate it" ([oz-lop41] p.7).

### B6. Fill execution and minimum proceeds
Order of `_fill` ([in-fill] L263-L441):
1. Extension, sender, expiry, epoch and predicate checks.
2. Compute amounts.
3. **Write the invalidator** (L338-L342).
4. Maker pre-interaction.
5. Maker → taker transfer (L358-L376).
6. Taker interaction (`ITakerInteraction.takerInteraction`, L378-L383).
7. Taker → maker transfer of exactly `takingAmount` to `getReceiver()` (L386-L425).
8. Maker post-interaction.
9. `OrderFilled`.

- The taker supplies output from their own balance, or acquires it in the taker interaction. Minimum proceeds are enforced by the computed `takingAmount`, which is pulled with `transferFrom`. There is no balance-delta check.
- There is no `nonReentrant`. Safety comes from writing state before external calls, plus a `ReentrancyDetected` check after a maker permit for remaining-amount orders ([in-fill] L180-L183).
- OZ v4 trust note: any ERC-20-shaped token is accepted, including ones that "do not transfer the expected amount when calling transferFrom" (fee-on-transfer), and users must vet tokens ([oz-lop4] p.6).
- OZ L-01 (v4.1, acknowledged): a maker-chosen `makerPermit` target lets makers burn the taker's gas ([oz-lop41] p.10).

### B7. Failure handling
- `OrderExpired`, `PrivateOrder`, `WrongSeriesNonce`, `PredicateIsNotTrue` ([in-fill] L284-L297).
- `InvalidatedOrder` / `BitInvalidatedOrder` ([in-fill] L496; [in-bit] L44).
- `TransferFromMakerToTakerFailed` / `TransferFromTakerToMakerFailed` on a failed or false-returning `transferFrom` ([in-fill] L365-L371, L413-L419, L509-L523).
- All of these revert the whole fill.

### B8. Resolver incentives
- The taker keeps the spread. Dutch and range pricing are optional `IAmountGetter` extensions ([in-orderlib] L111-L166; [oz-lop41] p.7).
- There is no keeper-fee field in the core order. Integrator and protocol fees and the taker whitelist live in the `FeeTaker` extension ([in-feetaker] L79-L112; [oz-lopfee] p.5-6).

### B9. Privileged roles
- `LimitOrderProtocol is EIP712, Ownable, Pausable, OrderMixin`. The owner can `pause()`/`unpause()`, and `_fill` is `whenNotPaused` ([in-lop] L31-L58; [in-fill] L272).
- OZ `Ownable` v5.1.0 has one-step `transferOwnership` and `renounceOwnership` ([oz-ownable] L76-L89).
- The core gives the owner no function that moves user funds. Transfers go maker → taker and taker → receiver. The one exception is the WETH-unwrap path, which routes WETH through the contract and unwraps it within the same call ([in-fill] L358-L425).
- `simulate` does a `delegatecall` and always reverts with the result, so it cannot persist state ([in-fill] L71-L75).
- History. The April 2023 OZ audit (scope `e8539926`) said the protocol "does not have an owner" ([oz-lop4] p.6).
  - `Ownable` + `Pausable` entered `LimitOrderProtocol.sol` in commit [`3169ea4`](https://github.com/1inch/limit-order-protocol/commit/3169ea46932ef44114a215a60d1d91ef022b416d) ("add pausable", 31 Jan 2024), part of PR [#303](https://github.com/1inch/limit-order-protocol/pull/303) "Feature/pausable", merged 31 Jan 2024.
  - The first tag with it is `4.0.0-prerelease-19` (`1a32e059`). It is absent at `-prerelease-18` and present at `4.0.0` (checked with `gh api …/contents/contracts/LimitOrderProtocol.sol?ref=<tag>`).
- Audits covering the pause change:
  - Decurity V6.2 (scope PR #303, commit `3169ea4`, p.3): one Info finding, outside LOP ([dec-v62] p.7).
  - Hexens V6.2 (scope PR #303, p.5): no findings ([hex-v62] p.9).
  - Pessimistic V6.2, "Codebase update #2", LOP commit `1a32e059`: "The introduction of Ownable and Pausable features caused most of the changes". "the recheck discovered just two notes (N05, N06)" ([pess-v62] p.6-7).
- Not covering it: OZ v4.1's scope ends at `aab3364` (20 Oct 2023), which predates `3169ea4` (`gh api …/compare` returns `behind`). The later OZ audits (`cf8e50e`, `a6148e1`) postdate it, but their scopes exclude `LimitOrderProtocol.sol` ([oz-lopfee] p.4; [oz-lop434] p.4).

### B10. ERC-1271 and malleability
- EOA path: `ECDSA.recover(orderHash, r, vs)` with the compact signature. It enforces `s < secp256k1n/2 + 1` and returns 0 otherwise. `maker == 0` is rejected ([in-fill] L174; [su-ecdsa] L21, L63-L82).
- Contract path: `fillContractOrder*` calls `ECDSA.isValidSignature(maker, hash, sig)` and requires the magic value with returndata length 32 ([in-fill] L235; [su-ecdsa] L228-L249).
- The library warns that 65-byte and 64-byte forms are interchangeable, so code must never invalidate by signature bytes ([su-ecdsa] L90-L95). LOP invalidates by nonce or order hash.

### B11. Audits

| Auditor | Date | Scope | Findings relevant here |
|---|---|---|---|
| OpenZeppelin | 18 Apr 2023 | `e8539926` (v4 core) | 3 low, 5 notes. Trust note on non-standard ERC-20s ([oz-lop4]) |
| OpenZeppelin | 15 Dec 2023 | diff `e9b4573`…`aab3364` | M-01 forged cancel event (fixed), L-01 makerPermit gas grief (ack), L-02 hard-coded gas on ETH send (fixed). 1-wei grief and 1271 first-fill notes ([oz-lop41]) |
| OpenZeppelin | 16 May 2025 | LOP `cf8e50e` (FeeTaker, AmountGetter*) | 2 low, 6 notes ([oz-lopfee]) |
| OpenZeppelin | 10 Feb 2026 | `a6148e1` (Permit2Proxy) | M-01 zkSync Permit2 address, L-02 Permit2 nonces break multi-tx partial fills ([oz-lop434]) |

**Router V6 reports in the same folder ([in-audits-v6]).** The table lists each report's LOP scope
and the findings in this file's topics: replay/invalidation, rounding, reentrancy/interactions,
fee-on-transfer, owner/pause. Dates are as printed.

| Report | Date | LOP scope | Relevant findings |
|---|---|---|---|
| Consensys V6 ([cons-v6]) | 13 Mar–14 Apr 2023 (§1, p.1) | `38eb988e` (§2, p.1) | §6.1 (Medium, won't fix, p.4): with ERC-721/1155 assets and maker-controlled amount getters, the threshold check only bounds overpayment, so a malicious maker can deliver a lower token id than the taker expects. A malicious taker can do the same to a maker that allows partial fills. §7.1 (Minor, p.4-5): unsafe `uint160` cast in solidity-utils `SafeERC20` for Permit2, remediated in `4ecd734` (p.5) |
| Decurity V6 ([dec-v6]) | "03/08/2023 to 04/05/2023". Status table "as of Apr 3, 2023" (p.4, p.8) | `38eb988e` (p.4) | All LOP items "Not Fixed" in the status table (p.8-10). 5.1 (Medium, p.20): partially filled RFQ orders are invalidated, so 1-wei fills grief makers. 5.2 (Low, p.20): interaction target `< 20` bytes. 5.3 (Low, p.22): Permit2 amount `uint160` overflow. 5.5 (Info, p.23): no check that `recover` ≠ 0 with `maker == 0`. 5.6 (Info, p.24): hard-coded struct length in `OrderLib.hash`. Solidity-utils 6.1 (Medium, p.28): re-entrancy via `safeWithdrawTo` |
| Decurity V6.1 ([dec-v61]) | 09/10/2023–20/10/2023 (p.3) | Diff `4.0.0-prerelease-8`..master. Initial `da3e187f`. "Re-testing was done for the commit XXX" (p.3) | All "Not fixed" in the table (p.5-6), while the §3 Summary (p.5) says issues "have been fixed and re-tested". 5.1 (Low, p.8): maker can swap a CREATE2 `IAmountGetter` between simulation and fill, exploitable when taker threshold = 0. 5.4 (Low, p.10): `_fillContractOrder` skips the maker permit. 5.5 (Low, p.10): no zero `target` check. 5.7 (Info, p.13): 1271 makers using `recoverOrIsValidSignature` accept malleable signatures |
| Decurity V6.2 ([dec-v62]) | 02/05/2024–02/08/2024. Status "as of February 5, 2024" (p.4) | LOP PR #303 at `3169ea4` (the pause commit) (p.3) | None relevant. Only finding is 5.1 Info, a `selfdestruct` in a 1inch-contract executor (p.7) |
| Hexens V6 ([hex-v6]) | 16.03.2023–03.04.2023 (p.5) | `59a1b4a9` (p.11) | 14 findings (p.12). ONI-6 (High, acknowledged, p.16): with `threshold == 0` (the default) a maker-controlled getter can make the taker pay full for near-zero maker amount. Simulation does not protect. ONI-11 (Medium, acknowledged, p.18): ungassed maker-controlled calls (permit, predicate, getters, interactions) can gas-grief takers. ONI-2 (Low, acknowledged, p.20): typehash declares `address` for `maker`, `makerAsset` and `takerAsset`, which are `Address` (`uint256`) types |
| Hexens V6.1 ([hex-v61]) | 23.10.2023–06.11.2023 (p.5) | `da3e187f` (p.9) | 6 findings (p.10). Only LOP item is INOCT-5 (Info, p.23), TakerTraitsLib NatSpec. None relevant |
| Hexens V6.2 ([hex-v62]) | 05.02.2024–07.02.2024 (p.6) | LOP PR #303 (p.5) | 0 findings (p.9) |
| PeckShield V6 ([peck-v6]) | 7 Apr 2023 (p.1) | Only `1inch-contract` `1bdd5e8` (p.5) | Does not cover LOP. One Info finding on non-ERC20-compliant tokens in the router (p.10) |
| PeckShield V6.1 ([peck-v61]) | 22 Oct 2023 (p.1) | `d02b865`. Fix commit "TBD" (p.5) | PVE-003 (Low, p.15-16): `_ALLOW_MULTIPLE_FILLS_FLAG` not enforced in the `_fill*()` routines. Its "Status" field is blank (p.16) |
| OpenZeppelin Router V6 / V6.1 ([oz-r6]; [oz-r61]) | 18 Apr 2023 / 15 Dec 2023 (p.1) | None. Only `1inch-contract`, at `d1bfd3dc` and the diff `db5dfdf`..`83db150` (p.4) | Do not cover LOP |
| Pessimistic V6 ([pess-v6]) | 20 Oct 2023 (p.1). Audit 17 Mar–4 Apr 2023 plus update (p.7) | `38eb988e`, then `da3e187f` (p.4, p.6) | L03 (fixed, p.9): `ExtensionLib.customData` lacked a length check. N03 (commented, p.10): bit invalidation lets anyone kill partial-fill orders with a small fill ("expected behaviour") |
| Pessimistic V6.2 ([pess-v62]) | 6 Feb 2024 (p.1) | Adds `1a32e059`, the Ownable/Pausable update (p.6-7) | Same L03/N03 as V6 (p.9-10). N06 (new, p.11): a cancel can happen without an `OrderCancelled` event (two event types) |

How the pinned code (`4.3.4`) relates to these findings:
- Decurity V6 5.2: interaction targets need `data.length > 19` ([in-fill] L348, L431).
- Decurity V6 5.5: `maker == address(0)` is rejected ([in-fill] L174).
- Decurity V6 5.6: the hash uses the constant `_ORDER_STRUCT_SIZE` ([in-orderlib] L46, L62).
- PeckShield PVE-003: an order without `ALLOW_MULTIPLE_FILLS` uses the bit invalidator, which allows one fill per nonce ([in-maker] L151-L153; [in-bit] L40-L46).
- Hexens ONI-6: `threshold` is still optional. The check is skipped when it is 0 ([in-fill] L304-L305, L324-L325).
- Hexens ONI-2: the typehash still declares `address` fields ([in-orderlib] L34-L45).

### B12. Dependencies for chain 207 / solc 0.7.6
- Pragma `0.8.30` at 4.3.4 and `0.8.23` at 4.0.0. OZ `5.1.0` (`pragma ^0.8.20`) and `@1inch/solidity-utils` `6.7.1` ([in-mixin] L3; [in-pkg] L15, L18; [oz-eip712] L4; [in-hh] L21). None of it compiles under 0.7.6.
- Permit2 is optional (`USE_PERMIT2_FLAG`) ([in-maker] L20, L45; [in-fill] L361-L363). The core works with plain approvals, so a missing Permit2 only disables that path.
- Uses WETH (`IWETH` immutable) for native-asset flows ([in-fill] L39-L45, L359, L386-L403).

---

## Lessons for an on-chain-escrow, keeper-filled design on a Uniswap v3 fork

These are rules the evidence supports. VinuSwap's own constraints (no Permit2, no CREATE2
deployer, `tx.origin` fee discounts, refunds to the sender) were given and are not re-researched.

1. **Bind chainId and the contract address into every order identifier and signature, and recompute when the chainId changes.** Both designs do: [p2-eip712] L26-L35; [oz-eip712] L81-L90. UniswapX also commits the reactor in the order: [ux-resolved] L14-L16. With escrow, key orders by `keccak(chainid, address(this), orderId)` or by a storage id.
2. **Mark state before transfers and hooks.** 1inch writes the invalidator before its interactions and transfers ([in-fill] L338-L342). An earlier maker-permit call has its own `ReentrancyDetected` check ([in-fill] L175-L188). UniswapX uses `nonReentrant` on every entry point ([ux-base] L31-L74). Do both: CEI plus OpenZeppelin `ReentrancyGuard` (the spec uses solc 0.8 with OZ 5.x, `limit-order-settlement.md` §5.1).
3. **Round min-output up on partial fills, so rounding favours the order owner.** 1inch rounds taking up and making down ([in-amt] L9-L27). Cantina flagged inconsistent rounding ([cantina-ux] 3.3.3) and UniswapX now rounds in the swapper's favour ([ux-decay] L66-L84; [ux-excl] L77).
4. **Set a floor on partial-fill size, or disallow partials by default.** A 1-wei fill can kill a single-fill partial order ([oz-lop41] p.7). Decurity and Pessimistic reported the same class, and 1inch kept it as expected behaviour ([dec-v6] 5.1 p.20; [pess-v6] N03 p.10). Permit2-style single-use authorization breaks partials ([oz-lop434] L-02).
5. **Check proceeds with balance deltas, instead of trusting `transferFrom` amounts.** Neither design does, and both push fee-on-transfer risk onto users ([oz-lop4] p.6; [ux-currency] L41-L42). With escrow and a v3 swap, require the recipient's balance increase to be at least the computed minimum (spec §5.4 `InsufficientOutput`).
6. **Never pay out or sweep `balanceOf(this)` or `address(this).balance`.** UniswapX refunds `address(this).balance` to `msg.sender`, which includes others' ETH ([ux-base] L123-L128; [ux-abdk-v1] CVF-2 p.11). Track per-order escrow instead (`escrowedToken`, `escrowedNative`, spec §5.2). Use balance deltas only as post-checks (spec §5.4 `EscrowViolation`), never as the amount to send.
7. **Make keeper pay explicit and bounded, with no hard-coded gas stipends.** Neither has a keeper-fee field (A8, B8). Fixed stipends were flagged in both projects and removed ([oz-ux] M-02; [oz-lop41] L-02).
8. **Isolate per-order failures in batches,** or document all-or-nothing behaviour. One reverting order DoSes a UniswapX batch ([cantina-ux] 3.2.2).
9. **Keep owner powers off user funds.** Both owners can only change fees or pause ([ux-fees] L103-L107; [in-lop] L49-L58). Prefer two-step ownership: both use one-step ([solmate-owned] L39-L43; [oz-ownable] L84-L89). Make sure a fee module cannot DoS cancels or withdrawals ([oz-ux] L-02; [cantina-ux] 3.3.5).
10. **Cancel must always work, even when paused, and emit precise events.** 1inch's pause gates `_fill` only ([in-fill] L272), and cancel is not paused ([in-fill] L80-L88). Misleading cancel events were a Medium ([oz-lop41] M-01), and Pessimistic noted that a cancel can happen without `OrderCancelled` ([pess-v62] N06 p.11).
11. **Reject `ecrecover == 0` and enforce low-s if signatures are used at all.** See [ux-cosigner] L17 and [su-ecdsa] L21, L41. With on-chain placement, `msg.sender` auth removes this class entirely.
12. **Do not rely on signer state after the first fill.** 1inch checks 1271 only once ([oz-lop41] p.7-8). An escrow should re-check owner-controlled conditions on every fill.
13. **Compute amounts in the contract, and never let a zero bound mean "unchecked".** In 1inch, a maker-controlled amount getter plus the default `threshold == 0` lets a maker take the taker's funds ([hex-v6] ONI-6 p.16; [dec-v61] 5.1 p.8; [cons-v6] §6.1 p.4). The check is still optional at 4.3.4 ([in-fill] L304-L305). The spec computes `req` itself from stored order fields (§5.4).

---

[ux-base]: https://github.com/Uniswap/UniswapX/blob/4003bedfe781d125d9eadfb92ef98b06aae14321/src/reactors/BaseReactor.sol
[ux-limit]: https://github.com/Uniswap/UniswapX/blob/4003bedfe781d125d9eadfb92ef98b06aae14321/src/reactors/LimitOrderReactor.sol#L18-L44
[ux-structs]: https://github.com/Uniswap/UniswapX/blob/4003bedfe781d125d9eadfb92ef98b06aae14321/src/base/ReactorStructs.sol#L10-L57
[ux-orderinfo]: https://github.com/Uniswap/UniswapX/blob/4003bedfe781d125d9eadfb92ef98b06aae14321/src/lib/OrderInfoLib.sol#L8-L9
[ux-limitlib]: https://github.com/Uniswap/UniswapX/blob/4003bedfe781d125d9eadfb92ef98b06aae14321/src/lib/LimitOrderLib.sol#L8-L38
[ux-resolved]: https://github.com/Uniswap/UniswapX/blob/4003bedfe781d125d9eadfb92ef98b06aae14321/src/lib/ResolvedOrderLib.sol#L13-L21
[ux-currency]: https://github.com/Uniswap/UniswapX/blob/4003bedfe781d125d9eadfb92ef98b06aae14321/src/lib/CurrencyLibrary.sol#L36-L52
[ux-p2lib]: https://github.com/Uniswap/UniswapX/blob/4003bedfe781d125d9eadfb92ef98b06aae14321/src/lib/Permit2Lib.sol#L10-L27
[ux-fees]: https://github.com/Uniswap/UniswapX/blob/4003bedfe781d125d9eadfb92ef98b06aae14321/src/base/ProtocolFees.sol
[ux-excl]: https://github.com/Uniswap/UniswapX/blob/4003bedfe781d125d9eadfb92ef98b06aae14321/src/lib/ExclusivityLib.sol#L56-L98
[ux-decay]: https://github.com/Uniswap/UniswapX/blob/4003bedfe781d125d9eadfb92ef98b06aae14321/src/lib/DutchDecayLib.sol#L66-L84
[ux-cosigner]: https://github.com/Uniswap/UniswapX/blob/4003bedfe781d125d9eadfb92ef98b06aae14321/src/lib/CosignerLib.sol#L13-L17
[ux-readme]: https://github.com/Uniswap/UniswapX/blob/4003bedfe781d125d9eadfb92ef98b06aae14321/README.md#L13-L40
[ux-foundry]: https://github.com/Uniswap/UniswapX/blob/4003bedfe781d125d9eadfb92ef98b06aae14321/foundry.toml#L1-L3
[ux-newchain]: https://github.com/Uniswap/UniswapX/blob/4003bedfe781d125d9eadfb92ef98b06aae14321/playbook/NEW_CHAIN.md#L118-L238
[ux-abdk-v1]: https://github.com/Uniswap/UniswapX/blob/4003bedfe781d125d9eadfb92ef98b06aae14321/audit/v1/ABDK.pdf
[ux-abdk-v11]: https://github.com/Uniswap/UniswapX/blob/4003bedfe781d125d9eadfb92ef98b06aae14321/audit/v1.1/ABDK.pdf
[oz-ux]: https://github.com/Uniswap/UniswapX/blob/4003bedfe781d125d9eadfb92ef98b06aae14321/audit/v1.1/OpenZeppelin.pdf
[cantina-ux]: https://github.com/Uniswap/UniswapX/blob/4003bedfe781d125d9eadfb92ef98b06aae14321/audit/v2/spearbit.pdf
[ux-doc-overview]: https://developers.uniswap.org/docs/liquidity/uniswapx/overview
[ux-doc-arch]: https://developers.uniswap.org/docs/liquidity/uniswapx/concepts/architecture
[ux-doc-mainnet]: https://developers.uniswap.org/docs/liquidity/uniswapx/filling/mainnet/filling-on-mainnet
[ux-doc-permissionless]: https://developers.uniswap.org/docs/ecosystem/searchers/uniswapx-permissionless-filling
[p2-st]: https://github.com/Uniswap/permit2/blob/a9f1e5cd88aa4899b027861837498353857a1f50/src/SignatureTransfer.sol
[p2-ist]: https://github.com/Uniswap/permit2/blob/a9f1e5cd88aa4899b027861837498353857a1f50/src/interfaces/ISignatureTransfer.sol#L129-L133
[p2-eip712]: https://github.com/Uniswap/permit2/blob/a9f1e5cd88aa4899b027861837498353857a1f50/src/EIP712.sol#L15-L40
[p2-sigver]: https://github.com/Uniswap/permit2/blob/a9f1e5cd88aa4899b027861837498353857a1f50/src/libraries/SignatureVerification.sol#L21-L46
[p2-foundry]: https://github.com/Uniswap/permit2/blob/a9f1e5cd88aa4899b027861837498353857a1f50/foundry.toml#L1-L5
[p2-cs]: https://github.com/Uniswap/permit2/blob/a9f1e5cd88aa4899b027861837498353857a1f50/audits/Chainsecurity%20Audit.pdf
[p2-abdk]: https://github.com/Uniswap/permit2/blob/a9f1e5cd88aa4899b027861837498353857a1f50/audits/ABDKAudit.pdf
[in-readme]: https://github.com/1inch/limit-order-protocol/blob/7da29889efa2e635611e1caf60f85f595ff7f05f/README.md#L10-L26
[in-desc]: https://github.com/1inch/limit-order-protocol/blob/7da29889efa2e635611e1caf60f85f595ff7f05f/description.md#L918-L947
[in-lop]: https://github.com/1inch/limit-order-protocol/blob/7da29889efa2e635611e1caf60f85f595ff7f05f/contracts/LimitOrderProtocol.sol#L31-L58
[in-fill]: https://github.com/1inch/limit-order-protocol/blob/7da29889efa2e635611e1caf60f85f595ff7f05f/contracts/OrderMixin.sol
[in-mixin]: https://github.com/1inch/limit-order-protocol/blob/7da29889efa2e635611e1caf60f85f595ff7f05f/contracts/OrderMixin.sol#L3
[in-iorder]: https://github.com/1inch/limit-order-protocol/blob/7da29889efa2e635611e1caf60f85f595ff7f05f/contracts/interfaces/IOrderMixin.sol#L14-L23
[in-orderlib]: https://github.com/1inch/limit-order-protocol/blob/7da29889efa2e635611e1caf60f85f595ff7f05f/contracts/OrderLib.sol
[in-amt]: https://github.com/1inch/limit-order-protocol/blob/7da29889efa2e635611e1caf60f85f595ff7f05f/contracts/libraries/AmountCalculatorLib.sol#L9-L27
[in-maker]: https://github.com/1inch/limit-order-protocol/blob/7da29889efa2e635611e1caf60f85f595ff7f05f/contracts/libraries/MakerTraitsLib.sol
[in-taker]: https://github.com/1inch/limit-order-protocol/blob/7da29889efa2e635611e1caf60f85f595ff7f05f/contracts/libraries/TakerTraitsLib.sol#L12-L19
[in-bit]: https://github.com/1inch/limit-order-protocol/blob/7da29889efa2e635611e1caf60f85f595ff7f05f/contracts/libraries/BitInvalidatorLib.sol#L40-L61
[in-rem]: https://github.com/1inch/limit-order-protocol/blob/7da29889efa2e635611e1caf60f85f595ff7f05f/contracts/libraries/RemainingInvalidatorLib.sol#L51-L79
[in-epoch]: https://github.com/1inch/limit-order-protocol/blob/7da29889efa2e635611e1caf60f85f595ff7f05f/contracts/helpers/SeriesEpochManager.sol#L24-L48
[in-feetaker]: https://github.com/1inch/limit-order-protocol/blob/7da29889efa2e635611e1caf60f85f595ff7f05f/contracts/extensions/FeeTaker.sol#L79-L112
[in-pkg]: https://github.com/1inch/limit-order-protocol/blob/7da29889efa2e635611e1caf60f85f595ff7f05f/package.json#L15-L18
[in-hh]: https://github.com/1inch/limit-order-protocol/blob/7da29889efa2e635611e1caf60f85f595ff7f05f/hardhat.config.js#L21
[su-ecdsa]: https://github.com/1inch/solidity-utils/blob/f0c0d3d0be448d6dcb02f8ccbb1b7ab4c1eb9e10/contracts/libraries/ECDSA.sol
[oz-eip712]: https://github.com/OpenZeppelin/openzeppelin-contracts/blob/69c8def5f222ff96f2b5beff05dfba996368aa79/contracts/utils/cryptography/EIP712.sol
[oz-ownable]: https://github.com/OpenZeppelin/openzeppelin-contracts/blob/69c8def5f222ff96f2b5beff05dfba996368aa79/contracts/access/Ownable.sol#L76-L89
[solmate-owned]: https://github.com/transmissions11/solmate/blob/27545b09183a9852f7655535d3c56f1ca46f018d/src/auth/Owned.sol#L39-L43
[oz-lop4]: https://github.com/1inch/1inch-audits/blob/5ae3c633ac190c3bfb6ce0693206890673b3a02b/Aggregation%20Pr.%20V6%20and%20Limit%20Order%20Pr.V4/1inch%20Limit%20Order%20Protocol%20v4_OpenZeppelin.pdf
[oz-lop41]: https://github.com/1inch/1inch-audits/blob/5ae3c633ac190c3bfb6ce0693206890673b3a02b/Aggregation%20Pr.%20V6%20and%20Limit%20Order%20Pr.V4/1inch%20Limit%20Order%20Protocol%20v4.1_OpenZeppelin.pdf
[oz-lop434]: https://github.com/1inch/1inch-audits/blob/5ae3c633ac190c3bfb6ce0693206890673b3a02b/Limit%20Order%20Protocol%20v4.3.4/1inch%20Limit%20Order%20Protocol%20v4.3.4_OpenZeppelin.pdf
[oz-lopfee]: https://github.com/1inch/1inch-audits/blob/5ae3c633ac190c3bfb6ce0693206890673b3a02b/Fees%20for%20LO%20and%20Fusion%20V1/Fee%20flow%20v1-Open%20Zepplin.pdf
[in-audits-v6]: https://github.com/1inch/1inch-audits/tree/5ae3c633ac190c3bfb6ce0693206890673b3a02b/Aggregation%20Pr.%20V6%20and%20Limit%20Order%20Pr.V4
[in-doc-orderbook]: https://business.1inch.com/portal/documentation/apis/orderbook/introduction
[cons-v6]: https://github.com/1inch/1inch-audits/blob/5ae3c633ac190c3bfb6ce0693206890673b3a02b/Aggregation%20Pr.%20V6%20and%20Limit%20Order%20Pr.V4/1inch%20Aggregation%20Router%20V6_Consensys.pdf
[dec-v6]: https://github.com/1inch/1inch-audits/blob/5ae3c633ac190c3bfb6ce0693206890673b3a02b/Aggregation%20Pr.%20V6%20and%20Limit%20Order%20Pr.V4/1inch%20Aggregation%20Router%20V6_Decurity.pdf
[dec-v61]: https://github.com/1inch/1inch-audits/blob/5ae3c633ac190c3bfb6ce0693206890673b3a02b/Aggregation%20Pr.%20V6%20and%20Limit%20Order%20Pr.V4/1inch%20Aggregation%20Router%20V6.1_Decurity.pdf
[dec-v62]: https://github.com/1inch/1inch-audits/blob/5ae3c633ac190c3bfb6ce0693206890673b3a02b/Aggregation%20Pr.%20V6%20and%20Limit%20Order%20Pr.V4/1inch%20Aggregation%20Router%20V6.2_Decurity.pdf
[hex-v6]: https://github.com/1inch/1inch-audits/blob/5ae3c633ac190c3bfb6ce0693206890673b3a02b/Aggregation%20Pr.%20V6%20and%20Limit%20Order%20Pr.V4/1inch%20Aggregation%20Router%20V6_Hexens.pdf
[hex-v61]: https://github.com/1inch/1inch-audits/blob/5ae3c633ac190c3bfb6ce0693206890673b3a02b/Aggregation%20Pr.%20V6%20and%20Limit%20Order%20Pr.V4/1inch%20Aggregation%20Router%20V6.1_Hexens.pdf
[hex-v62]: https://github.com/1inch/1inch-audits/blob/5ae3c633ac190c3bfb6ce0693206890673b3a02b/Aggregation%20Pr.%20V6%20and%20Limit%20Order%20Pr.V4/1inch%20Aggregation%20Router%20V6.2_Hexens.pdf
[peck-v6]: https://github.com/1inch/1inch-audits/blob/5ae3c633ac190c3bfb6ce0693206890673b3a02b/Aggregation%20Pr.%20V6%20and%20Limit%20Order%20Pr.V4/1inch%20Aggregation%20Router%20V6_PeckShield.pdf
[peck-v61]: https://github.com/1inch/1inch-audits/blob/5ae3c633ac190c3bfb6ce0693206890673b3a02b/Aggregation%20Pr.%20V6%20and%20Limit%20Order%20Pr.V4/1inch%20Aggregation%20Router%20V6.1_PeckShield.pdf
[pess-v6]: https://github.com/1inch/1inch-audits/blob/5ae3c633ac190c3bfb6ce0693206890673b3a02b/Aggregation%20Pr.%20V6%20and%20Limit%20Order%20Pr.V4/1inch%20Aggregation%20Router%20V6_Pessimistic.pdf
[pess-v62]: https://github.com/1inch/1inch-audits/blob/5ae3c633ac190c3bfb6ce0693206890673b3a02b/Aggregation%20Pr.%20V6%20and%20Limit%20Order%20Pr.V4/1inch%20Aggregation%20Router%20V6.2_Pessimistic.pdf
[oz-r6]: https://github.com/1inch/1inch-audits/blob/5ae3c633ac190c3bfb6ce0693206890673b3a02b/Aggregation%20Pr.%20V6%20and%20Limit%20Order%20Pr.V4/1inch%20Aggregation%20Router%20V6_OpenZeppelin.pdf
[oz-r61]: https://github.com/1inch/1inch-audits/blob/5ae3c633ac190c3bfb6ce0693206890673b3a02b/Aggregation%20Pr.%20V6%20and%20Limit%20Order%20Pr.V4/1inch%20Aggregation%20Router%20V6.1_OpenZeppelin.pdf
