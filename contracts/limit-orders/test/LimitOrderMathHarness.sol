// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {LimitOrderMath} from "../LimitOrderMath.sol";

/// @title LimitOrderMathHarness
/// @notice Test-only access to the LimitOrderMath library that LimitOrderSettlement uses (spec §5.4), for the
///         differential check against the off-chain model in test/limit-orders/LimitOrderSettlement.fuzz.spec.ts.
contract LimitOrderMathHarness {
    struct Case {
        uint128 amountIn;
        uint128 minAmountOut;
        uint128 keeperFee;
        uint128 keeperFeePaid;
        uint128 rem;
        uint128 minFillIn;
        uint128 fillIn;
    }

    struct Result {
        bool legal;
        uint256 req;
        uint128 fee;
    }

    /// @notice LimitOrderMath on a batch of fill points, for a differential check against an off-chain model.
    ///         req and fee are computed only for legal fills (fee needs fillIn <= rem).
    function evaluate(Case[] calldata cases) external pure returns (Result[] memory out) {
        out = new Result[](cases.length);
        for (uint256 i = 0; i < cases.length; ++i) {
            Case calldata c = cases[i];
            bool ok = LimitOrderMath.isLegalFill(c.rem, c.minFillIn, c.fillIn);
            out[i].legal = ok;
            if (ok) {
                out[i].req = LimitOrderMath.requiredOut(c.minAmountOut, c.amountIn, c.fillIn);
                out[i].fee = LimitOrderMath.fee(c.keeperFee, c.keeperFeePaid, c.amountIn, c.rem, c.fillIn);
            }
        }
    }

    /// @notice The Python model's explicit legality cases.
    function explicitCases() external pure returns (bool) {
        require(!LimitOrderMath.isLegalFill(100, 0, 50), "all-or-nothing forbids partial");
        require(!LimitOrderMath.isLegalFill(100, 30, 20), "below minFillIn");
        require(!LimitOrderMath.isLegalFill(100, 30, 80), "leaves dust 20 < 30");
        require(LimitOrderMath.isLegalFill(30, 30, 30), "final remainder equal to minFillIn");
        require(!LimitOrderMath.isLegalFill(100, 30, 0), "zero fill");
        require(!LimitOrderMath.isLegalFill(100, 30, 101), "more than remaining");
        return true;
    }
}
