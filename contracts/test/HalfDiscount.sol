// SPDX-License-Identifier: MIT
pragma solidity ^0.7.0;

import '../core/interfaces/IFeeManager.sol';

contract HalfDiscount is IFeeManager {
    function computeFee(uint24 fee) external pure override returns (uint24) {
        return fee / 2;
    }
}