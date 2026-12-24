// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts-v5/token/ERC20/IERC20.sol";

/// @dev Test-only actors for the limit-order settlement suite. None of these is deployed anywhere.

/// @notice A contract account that forwards calls (so it can own orders, fill as `msg.sender`, or be a payee) and
///         whose receive() behaves according to `mode`:
///         0 Accept, 1 Reject (revert), 2 Burn (loop until out of gas), 3 ReturnBomb (return 65,536 bytes),
///         4 RevertBomb (revert with 65,536 bytes).
contract LOActor {
    uint8 public mode;

    function setMode(uint8 mode_) external {
        mode = mode_;
    }

    /// @notice Forward a call, bubbling any revert unchanged.
    function exec(address target, bytes calldata data) external payable returns (bytes memory ret) {
        bool ok;
        (ok, ret) = target.call{value: msg.value}(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
    }

    function approve(address token, address spender, uint256 amount) external {
        IERC20(token).approve(spender, amount);
    }

    receive() external payable {
        _onValue();
    }

    fallback() external payable {
        _onValue();
    }

    function _onValue() private view {
        uint8 m = mode;
        if (m == 0) return;
        if (m == 1) revert("rejected");
        if (m == 2) {
            while (true) {}
        }
        if (m == 3) {
            assembly {
                return(0, 65536)
            }
        }
        assembly {
            revert(0, 65536)
        }
    }
}

/// @notice Stateless gas burner, used as the delegate of an EIP-7702 delegated EOA: any call loops until the
///         forwarded gas runs out.
contract LOBurner {
    fallback() external payable {
        while (true) {}
    }
}

/// @notice A router stand-in for the constructor's RouterMismatch check.
contract LORouterStub {
    address public WETH9;
    address public factory;

    constructor(address weth9_, address factory_) {
        WETH9 = weth9_;
        factory = factory_;
    }
}

/// @notice A fee manager keyed on tx.origin, as TieredDiscount is (F2): half fee for listed origins.
contract LOTxOriginDiscount {
    mapping(address => bool) public discounted;

    function setDiscounted(address origin, bool on) external {
        discounted[origin] = on;
    }

    function computeFee(uint24 fee) external view returns (uint24) {
        return discounted[tx.origin] ? fee / 2 : fee;
    }
}

/// @notice A fee manager that always reverts (T19: denial of service on the pool).
contract LORevertingFeeManager {
    function computeFee(uint24) external pure returns (uint24) {
        revert("fee manager down");
    }
}

/// @notice A fee manager that tries to re-enter a target mid-swap (T19) and records the outcome.
contract LOReentrantFeeManager {
    address public target;
    bytes public data;
    bool public attempted;
    bool public lastOk;
    bytes public lastReturn;

    function arm(address target_, bytes calldata data_) external {
        target = target_;
        data = data_;
        attempted = false;
    }

    function computeFee(uint24 fee) external returns (uint24) {
        if (target != address(0) && !attempted) {
            attempted = true;
            (lastOk, lastReturn) = target.call(data);
        }
        return fee;
    }
}

interface ILORouterRefund {
    function refundETH() external payable;
}

/// @notice Test-only atomic helper (T18): clears the router's VC with refundETH(), then fills, in one transaction.
///         It forwards whatever it receives (the refund and the keeper fee) to `beneficiary`. #29 writes the real
///         KeeperBatch; this only shows that the settlement accepts the fill once the router holds no VC.
contract LOAtomicRefundFill {
    address public immutable router;
    address public immutable settlement;

    constructor(address router_, address settlement_) {
        router = router_;
        settlement = settlement_;
    }

    function refundAndFill(bytes calldata fillCall, address beneficiary) external returns (bytes memory ret) {
        ILORouterRefund(router).refundETH();
        bool ok;
        (ok, ret) = settlement.call(fillCall);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        (ok,) = beneficiary.call{value: address(this).balance}("");
        require(ok, "forward failed");
    }

    receive() external payable {}
}
