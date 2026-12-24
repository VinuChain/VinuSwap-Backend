// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {ERC20} from "@openzeppelin/contracts-v5/token/ERC20/ERC20.sol";

/// @dev Test-only tokens for the limit-order settlement suite. None of these is deployed anywhere.

/// @notice A plain mintable ERC-20.
contract LOTestToken is ERC20 {
    constructor(string memory name_) ERC20(name_, name_) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @notice Charges `feeBps` on every transfer whose sender or receiver is marked taxed; the fee is burned from the
///         amount the receiver gets (classic fee-on-transfer). With `taxAll`, every transfer is taxed.
contract LOFeeOnTransferToken is LOTestToken {
    uint256 public feeBps;
    bool public taxAll = true;
    mapping(address => bool) public taxedFrom;
    mapping(address => bool) public taxedTo;

    constructor(uint256 feeBps_) LOTestToken("FOT") {
        feeBps = feeBps_;
    }

    function configure(uint256 feeBps_, bool taxAll_) external {
        feeBps = feeBps_;
        taxAll = taxAll_;
    }

    function setTaxedFrom(address a, bool on) external {
        taxedFrom[a] = on;
    }

    function setTaxedTo(address a, bool on) external {
        taxedTo[a] = on;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0) && (taxAll || taxedFrom[from] || taxedTo[to])) {
            uint256 tax = (value * feeBps) / 10_000;
            super._update(from, address(0), tax);
            value -= tax;
        }
        super._update(from, to, value);
    }
}

/// @notice Charges the SENDER an extra `extra` on top of each outgoing transfer from a taxed address, so placement
///         (which only measures what the contract receives) passes but the contract loses more than it sends.
contract LOSenderTaxToken is LOTestToken {
    uint256 public extra;
    mapping(address => bool) public taxed;

    constructor() LOTestToken("STX") {}

    function setTax(address a, uint256 extra_) external {
        taxed[a] = true;
        extra = extra_;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (from != address(0) && to != address(0) && taxed[from] && extra > 0) {
            super._update(from, address(0), extra);
        }
    }
}

/// @notice A USDT-style blocklist: transfers to or from a blocked address revert.
contract LOBlocklistToken is LOTestToken {
    mapping(address => bool) public blocked;

    constructor() LOTestToken("BLK") {}

    function setBlocked(address a, bool on) external {
        blocked[a] = on;
    }

    function _update(address from, address to, uint256 value) internal override {
        require(!blocked[from] && !blocked[to], "blocked");
        super._update(from, to, value);
    }
}

/// @notice Calls `hook` on every transfer (before moving balances), which lets a test try to re-enter the
///         settlement from inside a token transfer. The hook's own failure is recorded, never propagated.
contract LOHookToken is LOTestToken {
    address public hook;
    bytes public hookData;
    bool public lastHookOk;
    bytes public lastHookReturn;
    uint256 public hookCalls;

    constructor() LOTestToken("HOOK") {}

    function setHook(address hook_, bytes calldata data) external {
        hook = hook_;
        hookData = data;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (hook != address(0) && from != address(0) && to != address(0)) {
            address h = hook;
            hook = address(0); // one attempt per arming, so the hook cannot loop
            (bool ok, bytes memory ret) = h.call(hookData);
            lastHookOk = ok;
            lastHookReturn = ret;
            hookCalls++;
        }
        super._update(from, to, value);
    }
}

/// @notice A valid ERC-20 whose balanceOf burns roughly `burn` gas (T10: an expensive but valid balanceOf).
contract LOExpensiveBalanceToken is LOTestToken {
    uint256 public burn;

    constructor(uint256 burn_) LOTestToken("EXP") {
        burn = burn_;
    }

    function setBurn(uint256 burn_) external {
        burn = burn_;
    }

    function balanceOf(address account) public view override returns (uint256) {
        uint256 target = burn;
        uint256 start = gasleft();
        while (start - gasleft() < target) {}
        return super.balanceOf(account);
    }
}

/// @notice Misbehaves on demand, to reach the settlement's hostile-token guards (I1, I4, D3).
///         `arm(trigger, kind, target, amount)` makes the next transfer whose sender is `trigger` also burn (kind 1)
///         or mint (kind 2) `amount` at `target`, once. `slash` burns from any account immediately.
contract LOHostileToken is LOTestToken {
    address public trigger;
    uint8 public kind;
    address public target;
    uint256 public amount;

    constructor() LOTestToken("HOSTILE") {}

    function arm(address trigger_, uint8 kind_, address target_, uint256 amount_) external {
        trigger = trigger_;
        kind = kind_;
        target = target_;
        amount = amount_;
    }

    function slash(address who, uint256 amount_) external {
        _burn(who, amount_);
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (kind != 0 && from == trigger && from != address(0) && to != address(0)) {
            uint8 k = kind;
            kind = 0;
            if (k == 1) _burn(target, amount);
            else _mint(target, amount);
        }
    }
}
