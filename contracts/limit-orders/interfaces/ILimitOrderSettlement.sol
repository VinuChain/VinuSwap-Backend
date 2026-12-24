// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title ILimitOrderSettlement
/// @notice Normative trading interface of the VinuSwap limit-order settlement contract specified in
///         docs/limit-orders/limit-order-settlement.md (L-SPEC, VinuChain/VinuSwap-Backend#26). Together with
///         ILimitOrderSettlementAdmin below it is the contract's complete external ABI: the implementation
///         (VinuChain/VinuSwap-Backend#27) must expose every function and event of both, plus the receive()
///         declared below, and no other external function. Errors: every error declared here, plus those inherited from OpenZeppelin 5.x (for example
///         OwnableUnauthorizedAccount, OwnableInvalidOwner, EnforcedPause, ExpectedPause,
///         ReentrancyGuardReentrantCall, SafeERC20FailedOperation). A change here is a spec change: edit the
///         spec first.
/// @dev Orders live on chain. A trader escrows `amountIn` of `tokenIn` plus a keeper fee in VC with
///      `placeOrder`. Anyone may `fill` an open order through the immutable VinuSwap SwapRouter, provided the
///      recipient receives at least the order's pro-rata minimum net proceeds. The owner may cancel at any
///      time; after the deadline anyone may cancel, and the escrow always returns to the owner.
interface ILimitOrderSettlement {
    /// @notice `None`: no such order. `Open`, `Filled` and `Cancelled` are stored. `Expired` is never stored:
    ///         `statusOf` derives it for an `Open` order whose deadline has passed.
    enum Status {
        None,
        Open,
        Filled,
        Cancelled,
        Expired
    }

    /// @notice Placement parameters. The caller becomes the order's owner.
    struct PlaceParams {
        address tokenIn; // ERC-20 sold; must equal WVC() when nativeIn is true
        address tokenOut; // ERC-20 bought; WVC for VC (output is never unwrapped)
        address recipient; // receives the output of every fill; not zero, not this contract, not ROUTER()
        uint128 amountIn; // total amount of tokenIn sold (> 0)
        uint128 minAmountOut; // minimum net tokenOut for the whole amountIn (> 0)
        uint128 minFillIn; // 0: all-or-nothing; otherwise the smallest partial fill, in tokenIn (<= amountIn)
        uint128 keeperFee; // VC (wei) escrowed for fillers, paid pro rata to filled amount (may be 0)
        uint64 deadline; // last timestamp (inclusive) at which a fill may execute
        bool nativeIn; // true: amountIn is paid in VC with the call and wrapped to WVC
    }

    /// @notice Stored order. `filledIn` and `keeperFeePaid` only ever grow.
    struct Order {
        address owner;
        uint64 deadline;
        Status status;
        bool nativeIn;
        address recipient;
        address tokenIn;
        address tokenOut;
        uint128 amountIn;
        uint128 filledIn;
        uint128 minAmountOut;
        uint128 minFillIn;
        uint128 keeperFee;
        uint128 keeperFeePaid;
    }

    // ----------------------------------------------------------------------------------------------- events

    event OrderPlaced(
        uint256 indexed orderId,
        address indexed owner,
        address indexed tokenIn,
        address tokenOut,
        address recipient,
        uint128 amountIn,
        uint128 minAmountOut,
        uint128 minFillIn,
        uint128 keeperFee,
        uint64 deadline,
        bool nativeIn
    );

    /// @param amountOut The recipient's measured tokenOut balance increase for this fill.
    /// @param fee The keeper fee paid for THIS fill (Order.keeperFeePaid is the running total).
    /// @param remainingIn amountIn - filledIn after this fill (0 means the order is Filled).
    event OrderFilled(
        uint256 indexed orderId,
        address indexed filler,
        uint128 fillIn,
        uint256 amountOut,
        uint128 fee,
        uint128 remainingIn
    );

    /// @param afterDeadline True when the order was past its deadline (any caller may cancel then).
    event OrderCancelled(
        uint256 indexed orderId,
        address indexed caller,
        uint128 refundedIn,
        uint128 refundedFee,
        bool afterDeadline
    );

    /// @notice Emitted when a VC payout could not be delivered as VC and was delivered as WVC instead.
    event NativePayoutWrapped(address indexed to, uint256 amount);

    // Ownership and pause events are declared in ILimitOrderSettlementAdmin.

    // ----------------------------------------------------------------------------------------------- errors

    error InvalidToken(); // zero address, no code, or tokenIn == tokenOut
    error InvalidRecipient(); // zero address, this contract or ROUTER()
    error InvalidAmount(); // amountIn or minAmountOut is 0, or minFillIn > amountIn
    error InvalidDeadline(); // deadline <= block.timestamp or > block.timestamp + MAX_LIFETIME
    error InvalidNativeValue(); // msg.value differs from (nativeIn ? amountIn : 0) + keeperFee, or nativeIn with tokenIn != WVC
    error TransferAmountMismatch(); // escrow received a different amount than requested (fee-on-transfer token)
    error UnknownOrder();
    error OrderNotOpen(); // Filled or Cancelled
    error OrderExpired(); // fill after the deadline
    error NotOrderOwner(); // cancel by a non-owner before the deadline
    error InvalidFillAmount(); // fillIn is 0, exceeds remaining, breaks all-or-nothing, is below minFillIn, or leaves dust
    error InvalidPath(); // malformed, wrong first or last token, or more than MAX_HOPS hops
    error InsufficientOutput(); // recipient received less than requiredOut
    error EscrowViolation(); // a fill or cancel debited other than exactly its amount, or changed the router's intermediates
    error RenounceDisabled();
    error InsufficientPayoutGas(); // gasleft() < PAYOUT_GAS_RESERVE + PAYOUT_MIN_CALL_GAS before a VC payout
    error RouterMismatch(); // constructor: router.WETH9() != wvc or router.factory() != factory

    // ----------------------------------------------------------------------------------------------- trading

    /// @notice Escrow a new order. Reverts while paused.
    function placeOrder(PlaceParams calldata params) external payable returns (uint256 orderId);

    /// @notice Fill `fillIn` of an open order through ROUTER().exactInput along `path`. Reverts while paused.
    ///         Pays the pro-rata keeper fee in VC to msg.sender.
    /// @param path Uniswap-v3 encoded path: tokenIn, (fee, token)+, ending in tokenOut; 1..MAX_HOPS hops.
    /// @return amountOut The recipient's measured tokenOut balance increase.
    function fill(uint256 orderId, uint128 fillIn, bytes calldata path) external returns (uint256 amountOut);

    /// @notice Cancel an open order and return the unfilled escrow and unpaid keeper fee to its owner.
    ///         The owner may cancel at any time; anyone may cancel once block.timestamp > deadline.
    ///         Never paused.
    function cancelOrder(uint256 orderId) external;

    /// @notice Accepts VC only from WVC (WVC.withdraw during cancelOrder); reverts for any other sender.
    ///         Not nonReentrant (WVC calls it while cancelOrder holds the guard); writes no state, makes no calls.
    receive() external payable;

    // ----------------------------------------------------------------------------------------------- views
    // An id is unknown when it is 0 or >= nextOrderId(). Behaviour in every state: spec §5.6.

    /// @notice The stored order. Reverts UnknownOrder for an unknown id. An expired order reads status Open.
    function getOrder(uint256 orderId) external view returns (Order memory);

    /// @notice None for an unknown id; Expired for an Open order past its deadline; otherwise the stored status.
    function statusOf(uint256 orderId) external view returns (Status);

    /// @notice Escrow still held: amountIn - filledIn while the stored status is Open (expired or not), 0 once
    ///         Filled or Cancelled. Reverts UnknownOrder for an unknown id.
    function remainingIn(uint256 orderId) external view returns (uint128);

    /// @notice ceil(minAmountOut * fillIn / amountIn) in uint256: what fill(orderId, fillIn, ...) would require
    ///         the recipient to receive. Reverts, in this order, UnknownOrder, OrderNotOpen (Filled or
    ///         Cancelled), OrderExpired, InvalidFillAmount (fillIn breaks a fill amount rule).
    function requiredOut(uint256 orderId, uint128 fillIn) external view returns (uint256);

    /// @notice The keeper fee fill(orderId, fillIn, ...) would pay: the unpaid remainder if fillIn equals the
    ///         remaining escrow, else floor(keeperFee * fillIn / amountIn) in uint256. Same reverts as requiredOut.
    function feeFor(uint256 orderId, uint128 fillIn) external view returns (uint256);

    /// @notice The id the next placed order receives. Ids start at 1 and are never reused.
    function nextOrderId() external view returns (uint256);

    /// @notice Sum of remainingIn over Open orders whose tokenIn is `token`.
    function escrowedToken(address token) external view returns (uint256);

    /// @notice Sum of unpaid keeper fees (VC, wei) over Open orders.
    function escrowedNative() external view returns (uint256);

    function ROUTER() external view returns (address);

    function WVC() external view returns (address);

    function FACTORY() external view returns (address);

    /// @notice block.number at construction. Consumers start their log scans here (spec §7.2).
    function DEPLOY_BLOCK() external view returns (uint256);

    function MAX_LIFETIME() external view returns (uint256);

    function MAX_HOPS() external view returns (uint256);

}

/// @title ILimitOrderSettlementAdmin
/// @notice Ownership and pause surface, as provided by OpenZeppelin 5.x Ownable2Step and Pausable plus the two
///         owner-only wrappers. Declared separately because the implementation inherits these members from
///         OpenZeppelin; #27 tests that the compiled ABI contains all of them (spec §11).
interface ILimitOrderSettlementAdmin {
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event Paused(address account);
    event Unpaused(address account);

    function owner() external view returns (address);

    function pendingOwner() external view returns (address);

    /// @notice Owner only. Nominates newOwner; takes effect only on acceptOwnership().
    function transferOwnership(address newOwner) external;

    /// @notice Pending owner only.
    function acceptOwnership() external;

    /// @notice Always reverts with ILimitOrderSettlement.RenounceDisabled.
    function renounceOwnership() external;

    function paused() external view returns (bool);

    /// @notice Owner only. Blocks placeOrder and fill; never cancelOrder.
    function pause() external;

    /// @notice Owner only.
    function unpause() external;
}
