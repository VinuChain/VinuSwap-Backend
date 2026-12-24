// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IBalanceOf {
    function balanceOf(address account) external view returns (uint256);
}

/// @title LinkedBalanceFixture
/// @notice TEST FIXTURE for the VinuSwap-Backend#24 fork proof only (case F). It is NOT a design
/// candidate: links never expire, one holder can link any number of keys, nothing caps or
/// revokes them, and the linked key never consents, so anyone can link any address (a VINU
/// holder's own EOA included) to themselves, or overwrite an existing link, and replace that
/// address's balance with their own. A real design needs the linked key's consent to every
/// link and every replacement. It shows that the VINU discount could follow the trader to a session key if the
/// TieredDiscount owner pointed `token` at a view like this one (a protocol change).
/// @dev Deployed only on a local anvil fork. Never deploy it to a live network.
contract LinkedBalanceFixture {
    IBalanceOf public immutable vinu;

    /// @notice The holder whose VINU balance a linked session key reports.
    mapping(address => address) public linkedTo;

    constructor(address _vinu) {
        vinu = IBalanceOf(_vinu);
    }

    /// @notice The caller (the VINU holder) links a session key to itself.
    function link(address sessionKey) external {
        linkedTo[sessionKey] = msg.sender;
    }

    /// @notice VINU balance of the holder a key is linked to, or of the key itself if unlinked.
    function balanceOf(address account) external view returns (uint256) {
        address holder = linkedTo[account];
        return vinu.balanceOf(holder == address(0) ? account : holder);
    }
}
