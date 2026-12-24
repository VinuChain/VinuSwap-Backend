# Session-key account systems: who becomes `tx.origin`?

Appendix to [One-click trading on session keys](../one-click-trading.md) (VinuSwap-Backend#24).

Research date: 2026-12-24. Sources are repo code, audit PDFs in those repos, EIP/ERC text and official docs. Code links are pinned to commit SHAs. No code from the audited repos was run, and nothing was signed or sent.

## Answer

**In none of the audited systems does a session-key action make the user's EOA `tx.origin`, unless the user's own key signs the outer transaction.** The systems differ only in who takes the user's place:

- **(a) The session key as an EOA.** Designed and supported in MetaMask Delegation Framework / ERC-7715, Coinbase Spend Permissions, and Alchemy Modular Account v2 (runtime validation). Also possible at contract level in Ithaca Account, and in Kernel only by installing the EOA as an executor or by a root validator hook that accepts it, both of which bypass Kernel's permission policies.
- **(b) The signer of the outer transaction that submits the UserOp bundle.** The only path for permission-based account execution in Kernel and for Smart Sessions UserOps. That is normally a bundler. Before EntryPoint v0.9 the direct `handleOps` caller may be an intermediary contract, so it need not be `tx.origin`; v0.9 requires them to be the same EOA (see Background below). A session-key EOA can submit the bundle itself ("self-bundling"), and is then `tx.origin`.
- **(b′) A relay that is not ERC-4337.** Porto / Ithaca Account's normal path: Ithaca's relay sends intents through its Orchestrator, so the relay is `tx.origin` (section 6, "Normal path is a relay").
- **(c) The user's EOA.** Only when the user's wallet signs the outer transaction.

What this means for the VinuSwap constraints:

- A discount based on `balanceOf(tx.origin)` reads the **session key's** VINU balance in case (a), and the bundler's or relay's in cases (b) and (b′). It reads the user's only in case (c), when the user's own key signs the outer transaction. In this repo the read is `computeFeeFor(fee, tx.origin)` at `contracts/periphery/TieredDiscount.sol:54`.
- Payback is keyed on the transaction sender (see the design doc, "VinuChain node" facts), so it would refund the session key, the bundler or the relay, and the user only in case (c).
- Case (a) meets "no relayer, no bundler, no paymaster", but the session key must hold native VC for gas.
- `msg.sender` at the DEX is a separate question. Account-execution systems (Alchemy, Kernel, Safe, Ithaca, and the MetaMask Delegation Framework itself) can call the DEX **from the user's account**. The permissions MetaMask's extension exposes cannot: they are token and native allowances, periodic and stream (approval revocation is listed for the Smart Accounts Kit only, not the extension), with no swap permission, so tokens leave the user's account before any swap (section 2, "No swap permission"). Spend Permissions moves tokens **to the spender**, which then trades as itself.

## Summary table

| System | Session-action submitter, so `tx.origin` | Can the session key self-send? | Audits | Maintenance as of 2026-12-24 | 7702 support |
|---|---|---|---|---|---|
| **Coinbase Smart Wallet** + `eip-7702-proxy` | No scoped session key in the account. An owner calls directly (an owner EOA that sends the outer transaction is `tx.origin`), or a UserOp goes through EntryPoint v0.6 (bundle submitter) | Only as a **full owner**, with no scoping | Wallet: Cantina ×2, Certora, Code4rena (2023-12 to 2024-04). Proxy: Cantina ×2 + competition (2025) | Active. Wallet last commit 2026-07-17, v1.1.0. Proxy last commit 2026-07-15, v1.0.0 | Yes, **only via `EIP7702Proxy`** |
| **Coinbase Spend Permissions** | The `spender`: `spend` requires `msg.sender == spender`. An EOA spender is `tx.origin` when it sends the outer transaction | **Yes**, but token pulls only, not swaps from the account | Cantina ×2 + competition (2024); SpendRouter: Cantina ×2 (2026-03) | Not archived. Last commit 2026-03-24, latest release v1.0.0 | Indirect, through Coinbase Smart Wallet |
| **MetaMask Delegation Framework** / **ERC-7715** | The delegate calls `redeemDelegations`. An EOA delegate is `tx.origin` when it sends the outer transaction; with a smart-account delegate, `tx.origin` is whoever signs the outer transaction (a bundler in MetaMask's documented smart-account flow) | **Yes, first-class** | Consensys Diligence ×5 (2024-06 to 2025-04); Cyfrin ×9 (2025-03 to 2026-10) | Active. Last push 2026-12-17, last `main` commit 2026-10-22, v1.3.0 | Yes, `EIP7702StatelessDeleGator` |
| **ZeroDev Kernel v3.3** (v4.0 pre-release) | Permission-based account execution: UserOp bundle submitter | With permissions, only by self-bundling the UserOp. Direct execution needs an EOA **executor** or a root validator hook that accepts the caller, and permission policies do not run on either | v3.0: ChainLight, KALOS (2024-04). v3.1: incremental (2024-06). None found for v3.2/v3.3 | Active. Last push 2026-12-05, v3.3 (2025-04-03), v4.0 pre-release (2026-10-05) | Yes, from v3.3 |
| **Smart Sessions** on Safe7579 / Nexus | UserOp execution: bundle submitter | No direct path. Self-bundling only | Cantina ×2, MiloTruck + bytes032 ×2 (2024), ChainLight (2025-07) | Not archived, quiet. Last `main` commit 2025-08-04, last push 2025-10-15, v1.0.0. README says **beta** | Depends on the host account |
| **Alchemy Modular Account v2** | Runtime path: the signer of the outer transaction; runtime validation checks the immediate caller against the registered signer, so this is the session key when it sends the outer transaction itself. UserOp path: bundle submitter | **Yes, with permission hooks applied** | v2: ChainLight (2024-11), Quantstamp (2024-12) | Active. Last push 2026-08-06, tag v2.0.2 (2026-08-06), latest GitHub release v2.0.0 | Yes, `SemiModularAccount7702` |
| **Porto / Ithaca Account** | Normally Ithaca's relay, via the Orchestrator | **Yes at contract level**: `execute` accepts a session-key signature from any caller | Riley Holterhus, Kaden, MiloTruck. No report file in the repo | **`porto` archived 2026-08-19, deprecated.** `account` not archived, last push 2026-01-03, v0.5.7 | Yes, native |

## Background: `handleOps` and `tx.origin`

`handleOps` is permissionless in every EntryPoint version, so "ERC-4337" does not strictly require a third-party bundler. A plain EOA can send the outer `handleOps` transaction for a valid UserOp from a smart account (for example, one its key controls) in every version, and that EOA is then `tx.origin`; on v0.9 an EOA with a 7702 delegation cannot (below). In the table, "bundle submitter" means the signer of the outer transaction that carries the bundle, which is `tx.origin`; before v0.9 the direct `handleOps` caller may be a contract in between.

- [v0.6.0 L92](https://github.com/eth-infinitism/account-abstraction/blob/abff2aca61a8f0934e533d0d352978055fddbd96/contracts/core/EntryPoint.sol#L92), [v0.7.0 L174-L177](https://github.com/eth-infinitism/account-abstraction/blob/7af70c8993a6f42973f520ae0752386a5032abe7/contracts/core/EntryPoint.sol#L174-L177), [v0.8.0 L58-L61](https://github.com/eth-infinitism/account-abstraction/blob/4cbc06072cdc19fd60f285c5997f4f7f57a588de/contracts/core/EntryPoint.sol#L58-L61): `nonReentrant` only, no caller check.
- [v0.9.0 L68-L75](https://github.com/eth-infinitism/account-abstraction/blob/b36a1ed52ae00da6f8a4c8d50181e2877e4fa410/contracts/core/EntryPoint.sol#L68-L75) requires `tx.origin == msg.sender && msg.sender.code.length == 0`. A plain session-key EOA passes. **An EOA with a 7702 delegation fails**, because its code length is not zero, so a delegated user cannot self-bundle on v0.9 even with a prompt.

Session-key self-bundling avoids a relayer, but `tx.origin` is then the session key, and it needs an EntryPoint on the chain (see the on-chain section).

## 1. Coinbase Smart Wallet, EIP-7702 Proxy, Spend Permissions

### Smart Wallet

- **Access:** `execute` and `executeBatch` are `onlyEntryPointOrOwner` ([CoinbaseSmartWallet.sol L85-L91](https://github.com/coinbase/smart-wallet/blob/a4e83fd36c47b64cb4e21e1fa6bb9b04181a66da/src/CoinbaseSmartWallet.sol#L85-L91), [L228-L246](https://github.com/coinbase/smart-wallet/blob/a4e83fd36c47b64cb4e21e1fa6bb9b04181a66da/src/CoinbaseSmartWallet.sol#L228-L246)). `_checkOwner` accepts an owner address or the account itself ([MultiOwnable.sol L271-L277](https://github.com/coinbase/smart-wallet/blob/a4e83fd36c47b64cb4e21e1fa6bb9b04181a66da/src/MultiOwnable.sol#L271-L277)).
- **Direct calls:** "Ethereum address owners can call directly to the smart contract wallet to transact and also transact via user operations." ([README L16](https://github.com/coinbase/smart-wallet/blob/a4e83fd36c47b64cb4e21e1fa6bb9b04181a66da/README.md#L16))
- **No scoping:** owners are equal and independent ([README L11](https://github.com/coinbase/smart-wallet/blob/a4e83fd36c47b64cb4e21e1fa6bb9b04181a66da/README.md#L11)). A session key added as an owner EOA could self-send, but would have full control of the account.
- **EntryPoint:** v0.6, hardcoded ([L251-L253](https://github.com/coinbase/smart-wallet/blob/a4e83fd36c47b64cb4e21e1fa6bb9b04181a66da/src/CoinbaseSmartWallet.sol#L251-L253)).
- **Delegation warning:** "Do **not** directly delegate to a Coinbase Smart Wallet **implementation** contract via EIP-7702. Delegating directly to an implementation can create a security vulnerability." It says to use the `EIP7702Proxy` pattern instead ([README L81-L87](https://github.com/coinbase/smart-wallet/blob/a4e83fd36c47b64cb4e21e1fa6bb9b04181a66da/README.md#L81-L87)).

Audits ([folder](https://github.com/coinbase/smart-wallet/tree/a4e83fd36c47b64cb4e21e1fa6bb9b04181a66da/audits)):

| Auditor | Date | File |
|---|---|---|
| Cantina | Review 2023-12-11 to 13, report 2024-01-07 | [Cantina-December-2023.pdf](https://github.com/coinbase/smart-wallet/blob/a4e83fd36c47b64cb4e21e1fa6bb9b04181a66da/audits/Cantina-December-2023.pdf) |
| Certora | 2024-02 | [Certora-February-2024.pdf](https://github.com/coinbase/smart-wallet/blob/a4e83fd36c47b64cb4e21e1fa6bb9b04181a66da/audits/Certora-February-2024.pdf) |
| Code4rena | Contest 2024-03-14 to 21 | [report](https://code4rena.com/reports/2024-03-coinbase) |
| Cantina | Review 2024-04-15 to 19, report 2024-04-23 | [Cantina-April-2024.pdf](https://github.com/coinbase/smart-wallet/blob/a4e83fd36c47b64cb4e21e1fa6bb9b04181a66da/audits/Cantina-April-2024.pdf) |

The folder has no report dated after April 2024, while v1.1.0 was tagged in July 2025.

### EIP-7702 Proxy

- The EOA delegates to `EIP7702Proxy`, then signs a `setImplementation` payload that sets the implementation and initializes it atomically ([README L143-L158](https://github.com/base/eip-7702-proxy/blob/80a4cd29f2ec38764d733e61e9c99923eb3230e5/README.md#L143-L158)).
- The proxy adds no scoped session-key execution path, so submission rules are those of Smart Wallet above. Besides setup, it handles ERC-1271 validation, falling back to an `ecrecover` check against the EOA itself ([EIP7702Proxy.sol L112-L140](https://github.com/base/eip-7702-proxy/blob/80a4cd29f2ec38764d733e61e9c99923eb3230e5/src/EIP7702Proxy.sol#L112-L140)).
- Audits: Cantina/Spearbit, reviews 2025-02-04 to 05 and 2025-03-06 to 07, plus a competition 2025-03-20 to 25 ([README L162-L170](https://github.com/base/eip-7702-proxy/blob/80a4cd29f2ec38764d733e61e9c99923eb3230e5/README.md#L162-L170)).

### Spend Permissions

- **`spend`:** `requireSender(spendPermission.spender)`, so only the spender can call it ([SpendPermissionManager.sol L246-L249](https://github.com/coinbase/spend-permissions/blob/e0004e63edc4e17de7aa978293800ac7a16892e5/src/SpendPermissionManager.sol#L246-L249), [L420-L426](https://github.com/coinbase/spend-permissions/blob/e0004e63edc4e17de7aa978293800ac7a16892e5/src/SpendPermissionManager.sol#L420-L426)). That check fixes `msg.sender` only. An EOA spender that sends the outer transaction itself is `tx.origin`; a 7702-delegated spender could also make the call inside someone else's transaction, as case C in the design doc shows for outgoing calls.
- **`approveWithSignature`:** no sender check. Anyone can submit the user's signature ([L293-L306](https://github.com/coinbase/spend-permissions/blob/e0004e63edc4e17de7aa978293800ac7a16892e5/src/SpendPermissionManager.sol#L293-L306)). `approve` must come from the account ([L277-L283](https://github.com/coinbase/spend-permissions/blob/e0004e63edc4e17de7aa978293800ac7a16892e5/src/SpendPermissionManager.sol#L277-L283)).
- **No EntryPoint for spends:** "This approach does **not** use the ERC-4337 EntryPoint to prompt external calls from user accounts" ([README L50](https://github.com/coinbase/spend-permissions/blob/e0004e63edc4e17de7aa978293800ac7a16892e5/README.md#L50)).
- **Cannot swap from the account:** "This approach does **not** enable apps to make arbitrary external calls from user accounts" ([README L44](https://github.com/coinbase/spend-permissions/blob/e0004e63edc4e17de7aa978293800ac7a16892e5/README.md#L44)). Tokens go to the spender ([L425](https://github.com/coinbase/spend-permissions/blob/e0004e63edc4e17de7aa978293800ac7a16892e5/src/SpendPermissionManager.sol#L425)), which must then swap and return the output.
- **Tied to Coinbase Smart Wallet:** execution goes through `CoinbaseSmartWallet.execute` ([L764-L766](https://github.com/coinbase/spend-permissions/blob/e0004e63edc4e17de7aa978293800ac7a16892e5/src/SpendPermissionManager.sol#L764-L766)), and the manager must be an owner of the account ([README L38](https://github.com/coinbase/spend-permissions/blob/e0004e63edc4e17de7aa978293800ac7a16892e5/README.md#L38)).
- **Audits:** Cantina 2024-10-29, competition 2024-10-30 to 11-06, Cantina 2024-12-10; SpendRouter 2026-03-18 and 2026-03-21 ([README L141-L158](https://github.com/coinbase/spend-permissions/blob/e0004e63edc4e17de7aa978293800ac7a16892e5/README.md#L141-L158)).

## 2. MetaMask Delegation Framework and ERC-7715

### Delegation Framework

- **Caller check:** `redeemDelegations` is a plain external function. For a nonempty delegation chain, it reverts unless the leaf `delegate` is `msg.sender` or `ANY_DELEGATE` ([DelegationManager.sol L126-L132](https://github.com/MetaMask/delegation-framework/blob/b4b8c41fc912455a1af2300bfcd1276676b92a2e/src/DelegationManager.sol#L126-L132), [L155-L158](https://github.com/MetaMask/delegation-framework/blob/b4b8c41fc912455a1af2300bfcd1276676b92a2e/src/DelegationManager.sol#L155-L158)). That check fixes `msg.sender` only: an EOA delegate that sends the outer transaction itself is `tx.origin`.
- **Execution:** for a nonempty delegation chain, the manager calls `executeFromExecutor` on the root delegator ([L251-L253](https://github.com/MetaMask/delegation-framework/blob/b4b8c41fc912455a1af2300bfcd1276676b92a2e/src/DelegationManager.sol#L251-L253)), so the DEX sees `msg.sender` = the user's account. An empty chain is a self-authorized execution: the manager calls `executeFromExecutor` on the caller's own account, with no delegation from the user ([L144-L149](https://github.com/MetaMask/delegation-framework/blob/b4b8c41fc912455a1af2300bfcd1276676b92a2e/src/DelegationManager.sol#L144-L149), [L229-L233](https://github.com/MetaMask/delegation-framework/blob/b4b8c41fc912455a1af2300bfcd1276676b92a2e/src/DelegationManager.sol#L229-L233)).
- **The user's account needs code:** `executeFromExecutor` is `onlyDelegationManager` on the delegator contract ([EIP7702DeleGatorCore.sol L242-L250](https://github.com/MetaMask/delegation-framework/blob/b4b8c41fc912455a1af2300bfcd1276676b92a2e/src/EIP7702/EIP7702DeleGatorCore.sol#L242-L250)). An undelegated EOA has no such function to run.
- **7702:** `EIP7702StatelessDeleGator`. The only valid signer is the EOA itself ([L54-L58](https://github.com/MetaMask/delegation-framework/blob/b4b8c41fc912455a1af2300bfcd1276676b92a2e/src/EIP7702/EIP7702StatelessDeleGator.sol#L54-L58)). Its own `execute` accepts only the EntryPoint or self ([EIP7702DeleGatorCore.sol L124-L127](https://github.com/MetaMask/delegation-framework/blob/b4b8c41fc912455a1af2300bfcd1276676b92a2e/src/EIP7702/EIP7702DeleGatorCore.sol#L124-L127)).
- **Release status:** tags are the audited versions and `main` is the development branch ([README L4](https://github.com/MetaMask/delegation-framework/blob/b4b8c41fc912455a1af2300bfcd1276676b92a2e/README.md#L4)). `DelegationManager.sol` and `src/EIP7702/` are identical at tag v1.3.0 (`bfbdf9795a976833ed2fa000baf42fbb83958b03`) and at `main`.
- **Deployments:** VinuChain is not in the list ([Deployments.md L38-L95](https://github.com/MetaMask/delegation-framework/blob/b4b8c41fc912455a1af2300bfcd1276676b92a2e/documents/Deployments.md#L38-L95)).

Audits ([folder](https://github.com/MetaMask/delegation-framework/tree/b4b8c41fc912455a1af2300bfcd1276676b92a2e/audits)):

| Auditor | Reports |
|---|---|
| Consensys Diligence | 2024-06, 2024-08, 2024-10 (file `diligence-9-24.pdf`), 2025-02, 2025-04 |
| Cyfrin, framework | 2025-03-18 (scope includes both EIP-7702 contracts), 2025-04-01, 2025-05-01, 2025-05-07, 2025-09-01 |
| Cyfrin, add-ons | 2026-04-20, 2026-05-13, 2026-10-05, 2026-10-15 (Veda adapters, approval-revocation enforcer, vault migration) |

### ERC-7715

- **Method name:** the current text (status Draft) defines `wallet_requestExecutionPermissions` ([L16](https://github.com/ethereum/ERCs/blob/2adc3783667334a371eab433fecbe9953dc848e2/ERCS/erc-7715.md?plain=1#L16)). `wallet_grantPermissions` was the name in [earlier versions](https://github.com/ethereum/ERCs/blob/e1d58b0afa58c28b8ccb92c844370197c5caf7fa/ERCS/erc-7715.md?plain=1#L16), before commit `2adc3783667334a371eab433fecbe9953dc848e2` (2026-01-16).
- **Who executes:** the session account, not the user's wallet. "`to` is a field that identifies the DApp session account associated with the permission" ([L100](https://github.com/ethereum/ERCs/blob/2adc3783667334a371eab433fecbe9953dc848e2/ERCS/erc-7715.md?plain=1#L100)). The permission is "redeemable by the `account` defined in the `to` field", which may use "any account type (EOA or contract) to form a transaction or UserOp using whatever payment or relay infrastructure they prefer" ([L309](https://github.com/ethereum/ERCs/blob/2adc3783667334a371eab433fecbe9953dc848e2/ERCS/erc-7715.md?plain=1#L309)).
- **MetaMask docs agree:** "The session account can be a smart account or an externally owned account (EOA)." The user must be upgraded to a MetaMask smart account ([advanced-permissions.md L31-L33](https://github.com/MetaMask/metamask-docs/blob/33298aaf7a1a8bb607d169572409192e797509ae/smart-accounts-kit/concepts/advanced-permissions.md?plain=1#L31-L33)). An EOA session account sends "transactions directly to the network", and in MetaMask's documented smart-account flow the session uses a bundler ([guide L157-L162](https://github.com/MetaMask/metamask-docs/blob/33298aaf7a1a8bb607d169572409192e797509ae/smart-accounts-kit/guides/advanced-permissions/execute-on-metamask-users-behalf.md?plain=1#L157-L162)), although `redeemDelegations` does not require one: for a nonempty delegation chain, its only check on the caller is that `msg.sender` is the leaf delegate, unless the delegate is `ANY_DELEGATE` ([DelegationManager.sol L155-L158](https://github.com/MetaMask/delegation-framework/blob/b4b8c41fc912455a1af2300bfcd1276676b92a2e/src/DelegationManager.sol#L155-L158)).

Three limits matter for a bring-your-own-wallet DEX:

1. **Chain support.** VinuChain is not in MetaMask's supported networks for Smart Accounts or Advanced Permissions ([supported-networks.md L12-L111](https://github.com/MetaMask/metamask-docs/blob/33298aaf7a1a8bb607d169572409192e797509ae/smart-accounts-kit/get-started/supported-networks.md?plain=1#L12-L111)).
2. **No swap permission.** The listed types are ERC-20 and native allowance, periodic and stream, plus approval revocation, which is listed for the Smart Accounts Kit only and not for MetaMask Flask or production ([supported-advanced-permissions.md L15-L23](https://github.com/MetaMask/metamask-docs/blob/33298aaf7a1a8bb607d169572409192e797509ae/smart-accounts-kit/get-started/supported-advanced-permissions.md?plain=1#L15-L23)). The framework's ERC-20 periodic and streaming enforcers accept only `transfer` ([ERC20PeriodTransferEnforcer.sol L188](https://github.com/MetaMask/delegation-framework/blob/b4b8c41fc912455a1af2300bfcd1276676b92a2e/src/enforcers/ERC20PeriodTransferEnforcer.sol#L188), [ERC20StreamingEnforcer.sol L171](https://github.com/MetaMask/delegation-framework/blob/b4b8c41fc912455a1af2300bfcd1276676b92a2e/src/enforcers/ERC20StreamingEnforcer.sol#L171)). So tokens must first be transferred out of the user's account (for example to the session key) before any swap.
3. **No raw delegations.** "Regular delegations cannot be signed through the MetaMask extension" ([advanced-permissions.md L41](https://github.com/MetaMask/metamask-docs/blob/33298aaf7a1a8bb607d169572409192e797509ae/smart-accounts-kit/concepts/advanced-permissions.md?plain=1#L41)). A dapp cannot use a custom "router only" delegation with a normal MetaMask user.

## 3. ZeroDev Kernel

### v3.3 (latest non-pre-release)

- **Session keys use ERC-4337.** Permissions (policies plus a signer) are checked in UserOp validation, through `checkUserOpSignature` ([ValidationManager.sol L324-L336](https://github.com/zerodevapp/kernel/blob/cd697c7e21715d015e0643af22310a99aa17433b/src/core/ValidationManager.sol#L324-L336)). `validateUserOp` is `onlyEntryPoint` ([Kernel.sol L229-L233](https://github.com/zerodevapp/kernel/blob/cd697c7e21715d015e0643af22310a99aa17433b/src/Kernel.sol#L229-L233)). The deploy script uses EntryPoint v0.7 ([Deploy.s.sol L21](https://github.com/zerodevapp/kernel/blob/cd697c7e21715d015e0643af22310a99aa17433b/script/Deploy.s.sol#L21)).
- **`execute` is closed to Kernel's session permissions.** It allows the EntryPoint, self, or, when the root validator is also a hook, any caller that hook's `preCheck(msg.sender, ...)` accepts, with the hook's `postCheck` run after the call, which can still revert it ([L88-L103](https://github.com/zerodevapp/kernel/blob/cd697c7e21715d015e0643af22310a99aa17433b/src/Kernel.sol#L88-L103), [L330](https://github.com/zerodevapp/kernel/blob/cd697c7e21715d015e0643af22310a99aa17433b/src/Kernel.sol#L330)). That is root-hook authorization under the owner's root validator, decided by that hook's own logic. It is not Kernel's permission (session) validation, which does not run on a direct `execute` call: it runs in UserOp validation and, unless the permission sets `SKIP_SIGNATURE`, for ERC-1271 signatures through `isValidSignature` ([Kernel.sol L282-L284](https://github.com/zerodevapp/kernel/blob/cd697c7e21715d015e0643af22310a99aa17433b/src/Kernel.sol#L282-L284), [ValidationManager.sol L424-L475](https://github.com/zerodevapp/kernel/blob/cd697c7e21715d015e0643af22310a99aa17433b/src/core/ValidationManager.sol#L424-L475)). If a protocol accepts such a signature, `tx.origin` is whoever submits that transaction.
- **EOA executor exception.** `executeFromExecutor` checks only that `msg.sender` is an installed executor ([L309-L328](https://github.com/zerodevapp/kernel/blob/cd697c7e21715d015e0643af22310a99aa17433b/src/Kernel.sol#L309-L328)). Install with empty data ignores the `onInstall` result ([ExecutorManager.sol L31-L38](https://github.com/zerodevapp/kernel/blob/cd697c7e21715d015e0643af22310a99aa17433b/src/core/ExecutorManager.sol#L31-L38)), which [v3.2's release notes](https://github.com/zerodevapp/kernel/releases/tag/v3.2) say is for when an "account wants to give privilege to random address". An EOA executor can self-send and is `tx.origin`, but **permission policies do not run on this path**. Only an optional hook limits it.
- **7702:** added in v3.3 ([release](https://github.com/zerodevapp/kernel/releases/tag/v3.3), [ValidationManager.sol L337-L339](https://github.com/zerodevapp/kernel/blob/cd697c7e21715d015e0643af22310a99aa17433b/src/core/ValidationManager.sol#L337-L339)).
- **Audits** ([folder](https://github.com/zerodevapp/kernel/tree/cd697c7e21715d015e0643af22310a99aa17433b/audits)): ChainLight v3.0, 2024-04-05; KALOS v3 factory, 2024-04-12; Felix Kim, v3.1 incremental, 2024-05-27 to 06-09. The folder has no report identifiable as v3.2 or v3.3.

### v4.0 (GitHub pre-release, 2026-10-05)

- Same model on EntryPoint v0.9 ([README L60](https://github.com/zerodevapp/kernel/blob/c960b42d2ed4adb0d5328f6e762962debdf8e57a/README.md?plain=1#L60)). `execute` accepts only the EntryPoint or self ([Kernel.sol L256-L259](https://github.com/zerodevapp/kernel/blob/c960b42d2ed4adb0d5328f6e762962debdf8e57a/src/Kernel.sol#L256-L259)).
- EOA executors are explicitly supported: "Plain EOAs remain supported because calling an address without code succeeds" ([README L200-L207](https://github.com/zerodevapp/kernel/blob/c960b42d2ed4adb0d5328f6e762962debdf8e57a/README.md?plain=1#L200-L207)). Again, only an optional scoped hook limits them ([Kernel.sol L274-L291](https://github.com/zerodevapp/kernel/blob/c960b42d2ed4adb0d5328f6e762962debdf8e57a/src/Kernel.sol#L274-L291)).
- 7702 has a dedicated `Kernel7702` ([source](https://github.com/zerodevapp/kernel/blob/c960b42d2ed4adb0d5328f6e762962debdf8e57a/src/Kernel7702.sol#L14-L34)).
- **Audit:** Trail of Bits reviewed v4 (summary report dated 2026-08-28), per ZeroDev's [response file](https://github.com/zerodevapp/kernel/blob/104f1d6e1d86b236cec5e0ba2de980f69c969fca/audits/2026-08-trailofbits-pr60/response.md). The v4.0 tag contains no audit report, and [commit `cbb26eb3`](https://github.com/zerodevapp/kernel/commit/cbb26eb3e141c522c24467233e5b8077e3c2619c) has a title ending "defer audit publication" (in full: "chore: resolve dev conflicts and defer audit publication").

## 4. Safe with Rhinestone / Biconomy Smart Sessions

- **Validation path:** Smart Sessions is an ERC-7579 validator. `validateUserOp` checks the session key's signature and policies, and requires the caller to be the account ([SmartSession.sol L69-L98](https://github.com/erc7579/smartsessions/blob/f5aaf867f7e22f3b9d746ce6f404f3a56833757f/contracts/SmartSession.sol#L69-L98)). There is no function through which a session key can execute directly.
- **Safe path:** Safe is not ERC-7579 natively. The Safe7579 adapter adds it ([README L7](https://github.com/rhinestonewtf/safe7579/blob/1d7e41b2782b0a78b31df486c335debb4bf3b386/README.md#L7)). Its `validateUserOp` is `onlyEntryPoint` ([Safe7579.sol L253-L260](https://github.com/rhinestonewtf/safe7579/blob/1d7e41b2782b0a78b31df486c335debb4bf3b386/src/Safe7579.sol#L253-L260)), with EntryPoint v0.7 hardcoded ([AccessControl.sol L35-L36](https://github.com/rhinestonewtf/safe7579/blob/1d7e41b2782b0a78b31df486c335debb4bf3b386/src/core/AccessControl.sol#L35-L36)). So `tx.origin` is the bundle submitter.
- **Side path:** a session key can produce ERC-1271 signatures for the account ([SmartSession.sol L375-L397](https://github.com/erc7579/smartsessions/blob/f5aaf867f7e22f3b9d746ce6f404f3a56833757f/contracts/SmartSession.sol#L375-L397)). If a protocol accepts such a signature, `tx.origin` is whoever submits that transaction.
- **Status:** "This software is in beta and should be used at your own risk." ([README L48](https://github.com/erc7579/smartsessions/blob/f5aaf867f7e22f3b9d746ce6f404f3a56833757f/README.md#L48))
- **7702:** depends on the host account. Biconomy Nexus has [7702 tests](https://github.com/bcnmy/nexus/tree/9007ba1352e606575e32456512e25c41a9bf449c/test/foundry/unit/concrete/eip7702). Safe7579's source and README contain no mention of 7702.

Audits:

| Component | Auditor and date |
|---|---|
| Smart Sessions ([folder](https://github.com/erc7579/smartsessions/tree/f5aaf867f7e22f3b9d746ce6f404f3a56833757f/audits)) | Cantina, core and external policies, two reports 2024-10-08 |
| | MiloTruck + bytes032, 2024-11-09 and 2024-12-25 |
| | ChainLight, 2025-07-30 |
| Safe7579 ([folder](https://github.com/rhinestonewtf/safe7579/tree/1d7e41b2782b0a78b31df486c335debb4bf3b386/audits)) | Ackee Blockchain, 2024-07-05; ChainLight, 2025-04-15 |

Safe7579 is active: last push 2026-12-03, latest release v2.0.0 (2025-04-23).

## 5. Alchemy Modular Account v2

This is the cleanest scoped self-send path among the full smart accounts. Line numbers are for release v2.0.0 (`bd75c9eca7ff5a66aaebc3cf2dab43ddc4622482`), the source inspected; the same functions exist on `develop`. The v2 audit reports below name commit `14afcd8` as their baseline, and v2.0.0 is 53 commits ahead of it, with changes to `SemiModularAccount7702.sol`, the permission modules and `SingleSignerValidationModule.sol` ([comparison](https://github.com/alchemyplatform/modular-account/compare/14afcd8...bd75c9eca7ff5a66aaebc3cf2dab43ddc4622482)). Whether those changes were re-audited was not verified.

- **Path A, runtime validation:** a session-key EOA calls `executeWithRuntimeValidation` ([ModularAccountBase.sol L269-L273](https://github.com/alchemyplatform/modular-account/blob/bd75c9eca7ff5a66aaebc3cf2dab43ddc4622482/src/account/ModularAccountBase.sol#L269-L273)). `SingleSignerValidationModule.validateRuntime` checks that the caller is the registered signer ([L103-L116](https://github.com/alchemyplatform/modular-account/blob/bd75c9eca7ff5a66aaebc3cf2dab43ddc4622482/src/modules/validation/SingleSignerValidationModule.sol#L103-L116)).
- **Path B, direct call:** an address installed as a direct-call validation calls `execute` itself ([L656-L666](https://github.com/alchemyplatform/modular-account/blob/bd75c9eca7ff5a66aaebc3cf2dab43ddc4622482/src/account/ModularAccountBase.sol#L656-L666)).
- **Documented for session keys:** runtime validation "is used for direct calls from EOAs, other smart contracts, or session keys that have been granted specific permissions" ([Data-Encoding.md L370, `develop`](https://github.com/alchemyplatform/modular-account/blob/ab9c0c24752d83f79ba7b8c112797502d2c2c5a5/doc/Data-Encoding.md?plain=1#L370)).
- **Permissions apply:** for example, `AllowlistModule` has a runtime hook as well as a UserOp hook ([L149](https://github.com/alchemyplatform/modular-account/blob/bd75c9eca7ff5a66aaebc3cf2dab43ddc4622482/src/modules/permissions/AllowlistModule.sol#L149), [L161-L168](https://github.com/alchemyplatform/modular-account/blob/bd75c9eca7ff5a66aaebc3cf2dab43ddc4622482/src/modules/permissions/AllowlistModule.sol#L161-L168)).
- **Path C, UserOp:** EntryPoint v0.7 at v2.0.0 ([README L37](https://github.com/alchemyplatform/modular-account/blob/bd75c9eca7ff5a66aaebc3cf2dab43ddc4622482/README.md#L37)), v0.9 on `develop` ([README L37](https://github.com/alchemyplatform/modular-account/blob/ab9c0c24752d83f79ba7b8c112797502d2c2c5a5/README.md#L37)).
- **7702:** the delegate must be `SemiModularAccount7702` only. Another variant with an unprotected initializer would let an attacker take over the account ([README L165-L167, `develop`](https://github.com/alchemyplatform/modular-account/blob/ab9c0c24752d83f79ba7b8c112797502d2c2c5a5/README.md#L165-L167)).

Audits ([folder](https://github.com/alchemyplatform/modular-account/tree/bd75c9eca7ff5a66aaebc3cf2dab43ddc4622482/audits)):

| Version | Auditor and date | Note |
|---|---|---|
| v2 | ChainLight, 2024-11-28 (file dated 2024-12-03) | Commit `14afcd8` |
| v2 | Quantstamp, file dated 2024-12-11 | Commit `14afcd8`; also covers PR #275, the 7702 account |
| v1 | Spearbit 2024-01-31, Quantstamp 2024-02-19 | |

Tags v2.0.1 (2025-07-22) and v2.0.2 (2026-08-06) are newer than every report in the folder. The README warns that `develop` is under development and says to use tagged versions ([L15-L16](https://github.com/alchemyplatform/modular-account/blob/ab9c0c24752d83f79ba7b8c112797502d2c2c5a5/README.md#L15-L16)).

## 6. Porto / Ithaca Account

| Repo | Archived | Last push | Latest release |
|---|---|---|---|
| `ithacaxyz/porto` | **Yes, 2026-08-19T17:37:49Z** | 2026-08-19T17:17:08Z | porto@0.2.37 (2025-11-11) |
| `ithacaxyz/account` | **No** | 2026-01-03T20:20:58Z | v0.5.7 (2025-09-18) |

`gh api repos/ithacaxyz/porto --jq '.archived,.pushed_at'` gives `true` and the push time. The archive time comes from GraphQL `archivedAt`.

- **Deprecated:** "Porto is deprecated. Transfer your funds." ([README L4](https://github.com/ithacaxyz/porto/blob/03cd2582664524468aee999d599cb3d9e316f8f5/README.md?plain=1#L4))
- **Normal path is a relay:** the Relay is "responsible for building, simulating and sending intents to the contracts on behalf of a user" ([relay docs L3](https://github.com/ithacaxyz/porto/blob/03cd2582664524468aee999d599cb3d9e316f8f5/apps/docs/pages/relay/index.md?plain=1#L3)). `tx.origin` is then the relay.
- **Direct path exists:** `execute` with `opData` checks a nonce and a key signature but **not** `msg.sender` ([IthacaAccount.sol L698-L712](https://github.com/ithacaxyz/account/blob/767e973ad2a083aa3231a88b2472055d6c556307/src/IthacaAccount.sol#L698-L712)). `Secp256k1` keys with expiry are supported ([L517-L539](https://github.com/ithacaxyz/account/blob/767e973ad2a083aa3231a88b2472055d6c556307/src/IthacaAccount.sol#L517-L539)). A session-key EOA could sign and submit its own call, and would be `tx.origin`.
- **Audits:** "audited in a 2 week engagement by @MiloTruck @rholterhus @kadenzipfel" ([account README L37](https://github.com/ithacaxyz/account/blob/767e973ad2a083aa3231a88b2472055d6c556307/README.md#L37)). No date or report file is in the repo.

## 7. EIP-7702 quotes

File last changed in commit `bbc3f95844c37612a2f1b9e7477990bb717ecfa0` (2025-10-07). Read at repo HEAD `ac34b0a5761332f33805f910d6aab52ccc495954`. Status: Final. [Link](https://github.com/ethereum/EIPs/blob/bbc3f95844c37612a2f1b9e7477990bb717ecfa0/EIPS/eip-7702.md?plain=1).

**Authorization tuple** (L68, L104, L107-L115):

> `authorization_list = [[chain_id, address, nonce, y_parity, r, s], ...]`

> Verify the chain ID is 0 or the ID of the current chain.

> Let `authority = ecrecover(msg, y_parity, r, s)`. Where `msg = keccak(MAGIC || rlp([chain_id, address, nonce]))`.

> Verify the code of `authority` is empty or already delegated.

The `authority` is recovered from the tuple. The outer transaction has its own signature (L76-L78), so the two signers can differ.

**Delegation indicator** (L118-L119):

> Set the code of `authority` to be `0xef0100 || address`. This is a delegation indicator.

**Clearing a delegation** (L120-L123):

> If `address` is `0x0000000000000000000000000000000000000000`, do not write the delegation indicator. Clear the account's code by resetting the account's code hash to the empty code hash `0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470`.

**Transaction origination** (L193-L196):

> Modify the restriction put in place by EIP-3607 to allow EOAs whose code is a valid delegation indicator, i.e. `0xef0100 || address`, to originate transactions. Accounts with any other code values may not originate transactions.

**Self-sponsoring** (L299-L307):

> Self-sponsoring: allowing `tx.origin` to set code

> Allowing `tx.origin` to set code and execute its own delegated code enables what is called self-sponsoring. It allows users to take advantage of EIP-7702 without relying on any third party infrastructure.

> However, that means the EIP breaks the invariant that `msg.sender == tx.origin` only happens in the topmost execution frame of a transaction. This will affect smart contracts containing `require(msg.sender == tx.origin)` style checks.

**Alternatives listed for keeping that invariant, not part of the specification** (L340-L348):

> Set `tx.origin` to a constant `ENTRY_POINT` address when using the `CALL*` instruction in the context of an EOA.

> Set `tx.origin` to a special address derived from the sender or signer addresses.

> Disallow `tx.origin` from setting code. This would make the simple batching use cases impossible, but could be relaxed in the future.

**Backwards compatibility** (L483, L492-L494). These are invariants the EIP says it **breaks**, not ones it keeps:

> This EIP breaks a few invariants:

> `tx.origin == msg.sender` can only be true in the topmost frame of execution.
> Once an account has been delegated, it can invoke multiple calls per transaction.

**Security: setting code as `tx.origin`** (L556-L562):

> Allowing the sender of an EIP-7702 to also set code has the possibility to: Break atomic sandwich protections which rely on `tx.origin`; Break reentrancy guards of the style `require(tx.origin == msg.sender)`.

> The authors of this EIP believe the risks of allowing this are acceptable for the reasons outlined in the Rationale section.

**Dapps must not ask for authorizations** (L264-L272), relevant to bring-your-own wallets:

> Applications **must not** expect that they can suggest the user sign an authorization, and therefore it is the duty of the wallet to not provide an interface to do so.

> **There is no safe way to provide this interface**.

**What follows (inference):** the EIP never says a delegated account becomes `tx.origin` when someone else calls it. It uses `tx.origin` for the transaction sender throughout and leaves the opcode unchanged. A session key that sends the outer transaction calling a delegated account is therefore still `tx.origin`. The wallet, not VinuSwap, also chooses which delegate a user's EOA gets.

## On-chain presence on VinuChain (chain 207)

Read-only `eth_getCode` at `latest` through `https://rpc.vinuchain.org` (`eth_chainId` = `0xcf`), around block 15,716,342 on 2026-12-24. **Every address below returned no code.** As a positive control, `VinuSwapFactory` and `Controller` (addresses from `docs/OWNERSHIP.md`) returned bytecode on the same RPC. A re-check of six of them (EntryPoint v0.7 and v0.9, DelegationManager, EIP7702StatelessDeleGator, EIP7702Proxy, SemiModularAccount7702) on both chains at block 15,716,521 (207) found the same on 207; on testnet 206 only EntryPoint v0.7 has code (16,035 bytes).

| Contract | Canonical address |
|---|---|
| EntryPoint v0.6 | `0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789` |
| EntryPoint v0.7 | `0x0000000071727De22E5E9d8BAf0edAc6f37da032` |
| EntryPoint v0.8 | `0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108` |
| EntryPoint v0.9 | `0x433709009B8330FDa32311DF1C2AFA402eD8D009` |
| MetaMask DelegationManager v1.3.0 | `0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3` |
| MetaMask EIP7702StatelessDeleGator | `0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B` |
| Coinbase SpendPermissionManager | `0xf85210B21cC50302F477BA56686d2019dC9b67Ad` |
| Coinbase EIP7702Proxy | `0x7702cb554e6bFb442cb743A7dF23154544a7176C` |
| Coinbase Smart Wallet implementation | `0x000100abaad02f1cfC8Bbe32bD5a564817339E72` |
| Kernel v3.3 | `0xd6CEDDe84be40893d153Be9d467CD6aD37875b28` |
| Alchemy SemiModularAccount7702 | `0x69007702764179f14F51cdce752f4f775d74E139` |
| Deterministic CREATE2 factory | `0x4e59b44847b379578588920cA78FbF26c0B4956C` |
| Safe singleton factory | `0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7` |

This covers canonical addresses only. Copies at other addresses were not searched for.

## Could not verify

- **[unverified] Audit coverage of Kernel v3.2 and v3.3.** Checked the `audits/` folder at tag v3.3 and both release notes. Neither identifies a report for those versions.
- **[unverified] The Trail of Bits report on Kernel v4.** Only ZeroDev's response file was found, at an intermediate commit. The report itself was not found in the v4.0 tag.
- **[unverified] The Ithaca Account audit report and its date.** Checked the `account` repo tree and Porto's security docs page. Both name the auditors; neither gives a date or a report.
- **[unverified] Audit coverage of later releases:** Coinbase Smart Wallet v1.1.0, and Alchemy v2.0.0 (53 commits past the reports' baseline `14afcd8`), v2.0.1 and v2.0.2. No matching report is in either repo; one may exist elsewhere.
- **[unverified] Safe on EIP-7702.** No mention found in Safe7579's `src/` or README. Safe's own repos and docs were not surveyed.
- **[unverified] Live wallet behaviour on chain 207.** Whether MetaMask will upgrade an EOA or serve `wallet_requestExecutionPermissions` there was not tested. The docs do not list the chain. Other wallets, including those reached through WalletConnect, were not checked.
- **Audit PDFs were read for auditor, date and scope only.** Findings were not reviewed.
