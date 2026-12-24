// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Math} from "@openzeppelin/contracts-v5/utils/math/Math.sol";

/// @title LimitOrderMath
/// @notice The fill arithmetic of docs/limit-orders/limit-order-settlement.md §5.4, shared by LimitOrderSettlement
///         and its property-test harness so that the test exercises the exact code the contract runs.
/// @dev Every product of two order amounts is widened to uint256 before the multiplication (§4 "Arithmetic width").
library LimitOrderMath {
    /// @dev The §5.4 amount rules: 0 < fillIn <= rem; all-or-nothing when minFillIn == 0; otherwise a chunk of at
    ///      least minFillIn that leaves either nothing or at least minFillIn (no dust).
    function isLegalFill(uint128 rem, uint128 minFillIn, uint128 fillIn) internal pure returns (bool) {
        if (fillIn == 0 || fillIn > rem) return false;
        if (minFillIn == 0) return fillIn == rem;
        if (fillIn < minFillIn) return false;
        uint128 left = rem - fillIn;
        return left == 0 || left >= minFillIn;
    }

    /// @dev req = ceil(minAmountOut * fillIn / amountIn). Two uint128 operands cannot overflow uint256.
    function requiredOut(uint128 minAmountOut, uint128 amountIn, uint128 fillIn) internal pure returns (uint256) {
        return Math.ceilDiv(uint256(minAmountOut) * fillIn, amountIn);
    }

    /// @dev The unpaid remainder on the final fill (fillIn == rem), else floor(keeperFee * fillIn / amountIn).
    ///      Both are at most keeperFee, so they fit uint128.
    function fee(uint128 keeperFee, uint128 keeperFeePaid, uint128 amountIn, uint128 rem, uint128 fillIn)
        internal
        pure
        returns (uint128)
    {
        if (fillIn == rem) return keeperFee - keeperFeePaid;
        return uint128((uint256(keeperFee) * fillIn) / amountIn);
    }
}
