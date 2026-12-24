// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title SessionAccountFixture
/// @notice TEST FIXTURE for the VinuSwap-Backend#24 fork proof only. It is NOT an account
/// implementation candidate: it has no spend limits, no recipient limits, no audit, and its
/// target allow-list is never cleared. It exists to show which address becomes `tx.origin`
/// when an EIP-7702-delegated EOA runs calls (a) in a transaction the EOA sends itself and
/// (b) in a transaction a separate session key sends.
/// @dev Deployed only on a local anvil fork. Never deploy it to a live network.
contract SessionAccountFixture {
    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    /// @dev Namespaced storage, so this fixture's slots stay apart from any other delegate's.
    struct Layout {
        address key;
        uint64 expiry;
        mapping(address => bool) allowed;
    }

    bytes32 private constant SLOT = keccak256("vinuswap.design24.session-account-fixture");

    /// @notice Emitted from the delegated EOA's own address before each batch runs.
    event Executed(address indexed txOrigin, address indexed caller, uint256 calls);

    function _layout() private pure returns (Layout storage l) {
        bytes32 s = SLOT;
        assembly {
            l.slot := s
        }
    }

    /// @notice Runs a batch. Only the delegated EOA itself may call it (a self-sent transaction).
    function execute(Call[] calldata calls) external payable {
        require(msg.sender == address(this), "only self");
        _run(calls);
    }

    /// @notice Registers a session key with an expiry and a target allow-list. Only the EOA itself.
    function setSession(address key, uint64 expiry, address[] calldata targets) external {
        require(msg.sender == address(this), "only self");
        Layout storage l = _layout();
        l.key = key;
        l.expiry = expiry;
        for (uint256 i = 0; i < targets.length; i++) {
            l.allowed[targets[i]] = true;
        }
    }

    /// @notice Runs a batch on behalf of the EOA when the registered session key sends the transaction.
    function executeAsSession(Call[] calldata calls) external {
        Layout storage l = _layout();
        require(msg.sender == l.key, "not session key");
        require(block.timestamp < l.expiry, "session expired");
        for (uint256 i = 0; i < calls.length; i++) {
            require(l.allowed[calls[i].target], "target not allowed");
            require(calls[i].value == 0, "no value");
        }
        _run(calls);
    }

    function _run(Call[] calldata calls) private {
        emit Executed(tx.origin, msg.sender, calls.length);
        for (uint256 i = 0; i < calls.length; i++) {
            (bool ok, bytes memory ret) = calls[i].target.call{value: calls[i].value}(calls[i].data);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
    }

    receive() external payable {}
}
