// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Ownable} from "@openzeppelin/contracts-v5/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts-v5/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts-v5/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts-v5/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts-v5/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts-v5/token/ERC20/utils/SafeERC20.sol";

import {ISwapRouter} from "../periphery/interfaces/ISwapRouter.sol";
import {IPeripheryImmutableState} from "../periphery/interfaces/IPeripheryImmutableState.sol";

import {ILimitOrderSettlement} from "./interfaces/ILimitOrderSettlement.sol";
import {LimitOrderMath} from "./LimitOrderMath.sol";

/// @dev The WVC (WETH9-like) surface the settlement uses.
interface IWVC {
    function deposit() external payable;

    function withdraw(uint256 wad) external;
}

/// @title LimitOrderSettlement
/// @notice Escrowed, keeper-filled limit orders on VinuSwap, as specified in
///         docs/limit-orders/limit-order-settlement.md (L-SPEC). Section references (§) point there.
/// @dev Immutable: no proxy, no selfdestruct, no delegatecall. The owner (VinuSafe, two-step) can only pause and
///      unpause placement and fills and transfer ownership; it can never move escrow (I6).
contract LimitOrderSettlement is ILimitOrderSettlement, Ownable2Step, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ------------------------------------------------------------------------------------------- constants

    uint256 public constant MAX_LIFETIME = 180 days;
    uint256 public constant MAX_HOPS = 3;

    /// @dev §5.9. Gas kept back from a VC payout's CALL. It covers the CALL's own charges (value transfer, cold
    ///      access, a cold EIP-7702 delegate), the WVC fallback with zero balances, and every step after the payout
    ///      (the order event and the reentrancy-guard exit), with at least 10,000 gas to spare. Measured in
    ///      docs/limit-orders/gas-report.md.
    uint256 internal constant PAYOUT_GAS_RESERVE = 100_000;
    /// @dev §5.9. The least gas a payout CALL may be offered: enough for any EOA or ordinary receive().
    uint256 internal constant PAYOUT_MIN_CALL_GAS = 10_000;

    uint256 private constant ADDR_SIZE = 20;
    uint256 private constant HOP_SIZE = 23; // 3-byte fee + 20-byte token

    /// @dev One fill's working set (kept in memory to stay within the stack).
    struct Swap {
        address tokenIn;
        address tokenOut;
        address recipient;
        uint256 hops;
        uint256 req;
        uint256 bIn;
        uint256 bOut;
        uint256 bRcpt;
    }

    // ------------------------------------------------------------------------------------------- immutables

    address public immutable ROUTER;
    address public immutable WVC;
    address public immutable FACTORY;
    uint256 public immutable DEPLOY_BLOCK;

    // ------------------------------------------------------------------------------------------- state

    mapping(uint256 => Order) private _orders;
    uint256 public nextOrderId = 1;
    mapping(address token => uint256) public escrowedToken;
    uint256 public escrowedNative;

    // ------------------------------------------------------------------------------------------- construction

    /// @dev §5.1: the router must be wired to `wvc` and `factory`. Deploys paused (D9).
    constructor(address router, address wvc, address factory, address initialOwner) Ownable(initialOwner) {
        if (IPeripheryImmutableState(router).WETH9() != wvc || IPeripheryImmutableState(router).factory() != factory) {
            revert RouterMismatch();
        }
        ROUTER = router;
        WVC = wvc;
        FACTORY = factory;
        DEPLOY_BLOCK = block.number;
        _pause();
    }

    // ------------------------------------------------------------------------------------------- trading

    /// @inheritdoc ILimitOrderSettlement
    function placeOrder(PlaceParams calldata params)
        external
        payable
        nonReentrant
        whenNotPaused
        returns (uint256 orderId)
    {
        // 1. Admission rules (§4).
        _checkAdmission(params);

        // 2. Effects.
        orderId = nextOrderId++;
        _orders[orderId] = Order({
            owner: msg.sender,
            deadline: params.deadline,
            status: Status.Open,
            nativeIn: params.nativeIn,
            recipient: params.recipient,
            tokenIn: params.tokenIn,
            tokenOut: params.tokenOut,
            amountIn: params.amountIn,
            filledIn: 0,
            minAmountOut: params.minAmountOut,
            minFillIn: params.minFillIn,
            keeperFee: params.keeperFee,
            keeperFeePaid: 0
        });
        escrowedToken[params.tokenIn] += params.amountIn;
        escrowedNative += params.keeperFee;

        // 3. Pull the escrow; the contract must receive exactly amountIn (§5.3).
        if (params.nativeIn) {
            IWVC(WVC).deposit{value: params.amountIn}();
        } else {
            IERC20 token = IERC20(params.tokenIn);
            uint256 before = token.balanceOf(address(this));
            token.safeTransferFrom(msg.sender, address(this), params.amountIn);
            uint256 afterBal = token.balanceOf(address(this));
            if (afterBal < before || afterBal - before != params.amountIn) revert TransferAmountMismatch();
        }

        // 4. Event.
        emit OrderPlaced(
            orderId,
            msg.sender,
            params.tokenIn,
            params.tokenOut,
            params.recipient,
            params.amountIn,
            params.minAmountOut,
            params.minFillIn,
            params.keeperFee,
            params.deadline,
            params.nativeIn
        );
    }

    /// @inheritdoc ILimitOrderSettlement
    function fill(uint256 orderId, uint128 fillIn, bytes calldata path)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 amountOut)
    {
        // 1. Checks (§5.4).
        Order storage o = _fillableOrder(orderId);
        uint128 rem = o.amountIn - o.filledIn;
        _checkFillAmount(rem, o.minFillIn, fillIn);
        Swap memory s = Swap({
            tokenIn: o.tokenIn,
            tokenOut: o.tokenOut,
            recipient: o.recipient,
            hops: 0,
            req: 0,
            bIn: 0,
            bOut: 0,
            bRcpt: 0
        });
        s.hops = _checkPath(path, s.tokenIn, s.tokenOut);

        // 2. Amounts.
        s.req = LimitOrderMath.requiredOut(o.minAmountOut, o.amountIn, fillIn);
        uint128 fee = _feeFor(o, rem, fillIn);

        // 3. Effects, before any external call.
        o.filledIn += fillIn;
        o.keeperFeePaid += fee;
        escrowedToken[s.tokenIn] -= fillIn;
        escrowedNative -= fee;
        if (o.filledIn == o.amountIn) o.status = Status.Filled;

        // 4-5. Interactions and post-checks.
        amountOut = _swapAndCheck(s, fillIn, path);

        // 6. Keeper fee to msg.sender (§5.9), then the event.
        _payNative(msg.sender, fee);
        emit OrderFilled(orderId, msg.sender, fillIn, amountOut, fee, o.amountIn - o.filledIn);
    }

    /// @inheritdoc ILimitOrderSettlement
    function cancelOrder(uint256 orderId) external nonReentrant {
        // 1. Checks, in order: exists, Open, owner or past the deadline (§5.5).
        Order storage o = _knownOrder(orderId);
        if (o.status != Status.Open) revert OrderNotOpen();
        bool afterDeadline = block.timestamp > o.deadline;
        address owner_ = o.owner;
        if (msg.sender != owner_ && !afterDeadline) revert NotOrderOwner();

        // 2. Effects.
        o.status = Status.Cancelled;
        uint128 refundIn = o.amountIn - o.filledIn;
        uint128 refundFee = o.keeperFee - o.keeperFeePaid;
        address tokenIn = o.tokenIn;
        bool nativeIn = o.nativeIn;
        escrowedToken[tokenIn] -= refundIn;
        escrowedNative -= refundFee;

        // 3. Refund to the owner: escrow first, its exact-debit check, then the one VC payout.
        uint256 b = IERC20(tokenIn).balanceOf(address(this));
        if (nativeIn) {
            IWVC(WVC).withdraw(refundIn);
        } else {
            IERC20(tokenIn).safeTransfer(owner_, refundIn);
        }
        uint256 a = IERC20(tokenIn).balanceOf(address(this));
        if (a > b || b - a != refundIn || a < escrowedToken[tokenIn]) revert EscrowViolation();
        _payNative(owner_, nativeIn ? uint256(refundIn) + refundFee : refundFee);

        // 4. Event.
        emit OrderCancelled(orderId, msg.sender, refundIn, refundFee, afterDeadline);
    }

    /// @inheritdoc ILimitOrderSettlement
    /// @dev Deliberately not nonReentrant: WVC calls it from inside cancelOrder. Writes no state, makes no calls.
    receive() external payable {
        if (msg.sender != WVC) revert();
    }

    // ------------------------------------------------------------------------------------------- views

    /// @inheritdoc ILimitOrderSettlement
    function getOrder(uint256 orderId) external view returns (Order memory) {
        return _knownOrder(orderId);
    }

    /// @inheritdoc ILimitOrderSettlement
    function statusOf(uint256 orderId) external view returns (Status) {
        if (orderId == 0 || orderId >= nextOrderId) return Status.None;
        Order storage o = _orders[orderId];
        if (o.status == Status.Open && block.timestamp > o.deadline) return Status.Expired;
        return o.status;
    }

    /// @inheritdoc ILimitOrderSettlement
    function remainingIn(uint256 orderId) external view returns (uint128) {
        Order storage o = _knownOrder(orderId);
        return o.status == Status.Open ? o.amountIn - o.filledIn : 0;
    }

    /// @inheritdoc ILimitOrderSettlement
    function requiredOut(uint256 orderId, uint128 fillIn) external view returns (uint256) {
        Order storage o = _fillableOrder(orderId);
        _checkFillAmount(o.amountIn - o.filledIn, o.minFillIn, fillIn);
        return LimitOrderMath.requiredOut(o.minAmountOut, o.amountIn, fillIn);
    }

    /// @inheritdoc ILimitOrderSettlement
    function feeFor(uint256 orderId, uint128 fillIn) external view returns (uint256) {
        Order storage o = _fillableOrder(orderId);
        uint128 rem = o.amountIn - o.filledIn;
        _checkFillAmount(rem, o.minFillIn, fillIn);
        return _feeFor(o, rem, fillIn);
    }

    // ------------------------------------------------------------------------------------------- admin

    /// @notice Owner only. Blocks placeOrder and fill; never cancelOrder.
    function pause() external onlyOwner {
        _pause();
    }

    /// @notice Owner only.
    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Always reverts: the contract must never become unpausable by accident (§9.1).
    function renounceOwnership() public override {
        revert RenounceDisabled();
    }

    // ------------------------------------------------------------------------------------------- internals

    /// @dev Every §4 admission rule, each reverting with its interface error.
    function _checkAdmission(PlaceParams calldata params) private view {
        address tokenIn = params.tokenIn;
        address tokenOut = params.tokenOut;
        if (
            tokenIn == address(0) || tokenOut == address(0) || tokenIn == tokenOut || tokenIn.code.length == 0
                || tokenOut.code.length == 0
        ) revert InvalidToken();
        address recipient = params.recipient;
        if (recipient == address(0) || recipient == address(this) || recipient == ROUTER) revert InvalidRecipient();
        if (params.amountIn == 0 || params.minAmountOut == 0 || params.minFillIn > params.amountIn) {
            revert InvalidAmount();
        }
        if (params.deadline <= block.timestamp || params.deadline > block.timestamp + MAX_LIFETIME) {
            revert InvalidDeadline();
        }
        if (params.nativeIn) {
            if (tokenIn != WVC || msg.value != uint256(params.amountIn) + params.keeperFee) revert InvalidNativeValue();
        } else if (msg.value != params.keeperFee) {
            revert InvalidNativeValue();
        }
    }

    function _knownOrder(uint256 orderId) private view returns (Order storage o) {
        if (orderId == 0 || orderId >= nextOrderId) revert UnknownOrder();
        o = _orders[orderId];
    }

    /// @dev fill's error precedence: UnknownOrder, OrderNotOpen, OrderExpired (§5.6).
    function _fillableOrder(uint256 orderId) private view returns (Order storage o) {
        o = _knownOrder(orderId);
        if (o.status != Status.Open) revert OrderNotOpen();
        if (block.timestamp > o.deadline) revert OrderExpired();
    }

    /// @dev The §5.4 amount rules (LimitOrderMath.isLegalFill).
    function _checkFillAmount(uint128 rem, uint128 minFillIn, uint128 fillIn) private pure {
        if (!LimitOrderMath.isLegalFill(rem, minFillIn, fillIn)) revert InvalidFillAmount();
    }

    /// @dev The keeper fee of a fill (LimitOrderMath.fee).
    function _feeFor(Order storage o, uint128 rem, uint128 fillIn) private view returns (uint128) {
        return LimitOrderMath.fee(o.keeperFee, o.keeperFeePaid, o.amountIn, rem, fillIn);
    }

    /// @dev A Uniswap-v3 path of 20 + 23·h bytes, 1 <= h <= MAX_HOPS, from tokenIn to tokenOut. Returns h.
    function _checkPath(bytes calldata path, address tokenIn, address tokenOut) private pure returns (uint256 hops) {
        uint256 len = path.length;
        if (len < ADDR_SIZE + HOP_SIZE || (len - ADDR_SIZE) % HOP_SIZE != 0) revert InvalidPath();
        hops = (len - ADDR_SIZE) / HOP_SIZE;
        if (hops > MAX_HOPS || _tokenAt(path, 0) != tokenIn || _tokenAt(path, hops) != tokenOut) revert InvalidPath();
    }

    /// @dev The i-th token of a validated path (0 is the first token, h the last).
    function _tokenAt(bytes calldata path, uint256 i) private pure returns (address) {
        uint256 start = i * HOP_SIZE;
        return address(bytes20(path[start:start + ADDR_SIZE]));
    }

    /// @dev §5.4 steps 4 and 5: snapshot, swap through the router to the recipient, then the post-checks.
    function _swapAndCheck(Swap memory s, uint128 fillIn, bytes calldata path) private returns (uint256 amountOut) {
        s.bIn = IERC20(s.tokenIn).balanceOf(address(this));
        s.bOut = IERC20(s.tokenOut).balanceOf(address(this));
        s.bRcpt = IERC20(s.tokenOut).balanceOf(s.recipient);
        uint256[] memory routerHeld = new uint256[](s.hops - 1);
        for (uint256 i = 1; i < s.hops; ++i) {
            routerHeld[i - 1] = _routerHolding(_tokenAt(path, i));
        }

        IERC20(s.tokenIn).forceApprove(ROUTER, fillIn);
        ISwapRouter(ROUTER).exactInput(
            ISwapRouter.ExactInputParams({
                path: path,
                recipient: s.recipient,
                deadline: block.timestamp,
                amountIn: fillIn,
                amountOutMinimum: s.req
            })
        );
        IERC20(s.tokenIn).forceApprove(ROUTER, 0);

        // I4: exact debit of tokenIn, no debit of tokenOut.
        uint256 aIn = IERC20(s.tokenIn).balanceOf(address(this));
        uint256 aOut = IERC20(s.tokenOut).balanceOf(address(this));
        if (aIn > s.bIn || s.bIn - aIn != fillIn || aOut < s.bOut) revert EscrowViolation();
        // I4: the router's holding of every intermediate token (VC counted with WVC) is unchanged.
        for (uint256 i = 1; i < s.hops; ++i) {
            if (_routerHolding(_tokenAt(path, i)) != routerHeld[i - 1]) revert EscrowViolation();
        }
        // I1 for tokenIn and tokenOut.
        if (aIn < escrowedToken[s.tokenIn] || aOut < escrowedToken[s.tokenOut]) revert EscrowViolation();

        // Minimum net proceeds, measured at the recipient (D3).
        uint256 aRcpt = IERC20(s.tokenOut).balanceOf(s.recipient);
        if (aRcpt < s.bRcpt) revert InsufficientOutput();
        amountOut = aRcpt - s.bRcpt;
        if (amountOut < s.req) revert InsufficientOutput();
    }

    /// @dev The router's holding of an intermediate token; for WVC its VC is counted too (§5.4, T18).
    function _routerHolding(address token) private view returns (uint256) {
        uint256 held = IERC20(token).balanceOf(ROUTER);
        if (token == WVC) held += ROUTER.balance;
        return held;
    }

    /// @dev §5.9. Skipped for 0. The VC call is always attempted first, forwarding gasleft() - PAYOUT_GAS_RESERVE
    ///      and copying no return data; only if it fails is the amount wrapped and sent as WVC.
    function _payNative(address to, uint256 amount) private {
        if (amount == 0) return;
        if (gasleft() < PAYOUT_GAS_RESERVE + PAYOUT_MIN_CALL_GAS) revert InsufficientPayoutGas();
        uint256 callGas = gasleft() - PAYOUT_GAS_RESERVE;
        bool ok;
        assembly ("memory-safe") {
            ok := call(callGas, to, amount, 0, 0, 0, 0)
        }
        if (!ok) {
            IWVC(WVC).deposit{value: amount}();
            IERC20(WVC).safeTransfer(to, amount);
            emit NativePayoutWrapped(to, amount);
        }
    }
}
