// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {LimitOrderMath} from "../LimitOrderMath.sol";

/// @title LimitOrderMathHarness
/// @notice Test-only port of docs/limit-orders/evidence/fill_math_model.py (spec §5.4): random orders filled in
///         random legal chunks, run in the EVM against the LimitOrderMath library that LimitOrderSettlement uses.
///         Reverts with a reason on the first violated property.
contract LimitOrderMathHarness {
    uint256 private constant U128 = type(uint128).max;

    struct Stats {
        uint256 orders;
        uint256 fills;
    }

    uint256 private _state;

    function _next() private returns (uint256 r) {
        r = uint256(keccak256(abi.encode(_state)));
        _state = r;
    }

    /// @dev Uniform in [lo, hi] (hi - lo + 1 must not overflow, which holds for every call below).
    function _randint(uint256 lo, uint256 hi) private returns (uint256) {
        return lo + (_next() % (hi - lo + 1));
    }

    /// @notice Run `trials` random orders from `seed`. Returns the number of orders and fills checked.
    function run(uint256 seed, uint256 trials) external returns (Stats memory stats) {
        _state = seed;
        for (uint256 t = 0; t < trials; ++t) {
            stats.fills += _oneOrder();
            stats.orders++;
        }
    }

    function _oneOrder() private returns (uint256 n) {
        // Same distributions as the Python model: small or full-range uint128 values, fee 0 / small / full range,
        // minFillIn 0 (all-or-nothing) or in [1, amountIn].
        uint128 amountIn = uint128(_next() % 2 == 0 ? _randint(1, 1e6) : _randint(1, U128));
        uint128 minOut = uint128(_next() % 2 == 0 ? _randint(1, 1e6) : _randint(1, U128));
        uint256 feeChoice = _next() % 3;
        uint128 keeperFee = uint128(feeChoice == 0 ? 0 : feeChoice == 1 ? _randint(1, 1e4) : _randint(1, U128));
        uint128 minFill = uint128(_next() % 2 == 0 ? 0 : _randint(1, amountIn));

        uint128 filled;
        uint128 paid;
        uint256 outSum;
        while (filled < amountIn) {
            uint128 rem = amountIn - filled;
            require(minFill == 0 || rem >= minFill, "open remainder below minFillIn");
            // A random legal chunk: three random candidates, else the whole remainder.
            uint128 fillIn = rem;
            for (uint256 k = 0; k < 3; ++k) {
                uint128 c = uint128(_randint(1, rem));
                if (LimitOrderMath.isLegalFill(rem, minFill, c)) {
                    fillIn = c;
                    break;
                }
            }
            require(LimitOrderMath.isLegalFill(rem, minFill, fillIn), "whole remainder must be legal");

            uint256 req = LimitOrderMath.requiredOut(minOut, amountIn, fillIn);
            uint128 f = LimitOrderMath.fee(keeperFee, paid, amountIn, rem, fillIn);
            // Per-fill price never worse than the limit: req / fillIn >= minOut / amountIn.
            require(req * amountIn >= uint256(minOut) * fillIn, "price below limit");
            require(uint256(paid) + f <= keeperFee, "fees exceed keeperFee");

            filled += fillIn;
            paid += f;
            outSum += req;
            n++;
        }
        require(paid == keeperFee, "fees must sum exactly to keeperFee");
        require(outSum >= minOut && outSum <= uint256(minOut) + n - 1, "sum of minimums out of range");
    }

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
