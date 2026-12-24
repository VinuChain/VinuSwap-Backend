#!/usr/bin/env bash
# Fork proof for VinuSwap-Backend#24 (one-click trading on session keys).
#
# Question: when a trader's EOA is EIP-7702-delegated, which address does the VINU discount
# (TieredDiscount.computeFee -> computeFeeFor(fee, tx.origin)) see as tx.origin:
#   A. a plain self-sent swap (no delegation),
#   B. a self-sent batch through the trader's own delegated EOA,
#   C. a batch a separate session key sends to the trader's delegated EOA,
#   D. case C after the session key is given 10 T VINU (the trader's starting balance),
#   F. case C (session key back at 0 VINU) after the TieredDiscount owner points `token` at a
#      linked-balance view and the trader links the session key (a protocol change, on the fork),
#   E. a session-key call after the trader removes the delegation.
#
# Everything runs on a LOCAL anvil fork of chain 207 with the Prague hardfork. It signs only with
# throwaway keys generated for this run, plus anvil's unlocked impersonation of the deployer EOA
# on the fork (to make the VINU discount pilot's switch-on call, setFeeManagerOverride, the same
# call the pilot plans; the tier table stays the live table A, whereas the pilot switches on only
# under table B; and, for case F only, to call TieredDiscount.updateInfo).
# Nothing is ever sent to a live network.
#
# Usage: docs/design/one-click-trading/fork-proof/fork-proof.sh [output.json]
#        (default output: docs/design/one-click-trading/fork-run.json, the file the design links)
# Env:   FORK_URL (default https://rpc.vinuchain.org; only its host is written to the output),
#        FORK_BLOCK (default: the fork RPC's head block when the script starts; the public RPC
#        keeps only about 15-20 blocks of state, so an older block fails with "missing trie node"),
#        PORT (default 18546), FOUNDRY_BIN (directory holding anvil/cast/forge; default PATH).
# Needs: Foundry 1.11.0 (anvil/cast/forge with Prague, `cast send --auth` and `--force`, which
#        skips cast's confirmation prompt before it sends an EIP-7702 authorization), node >= 18.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="${1:-$HERE/../fork-run.json}"
FORK_URL="${FORK_URL:-https://rpc.vinuchain.org}"
PORT="${PORT:-18546}"
RPC="http://127.0.0.1:$PORT"
BIN="${FOUNDRY_BIN:+$FOUNDRY_BIN/}"
ANVIL="${BIN}anvil"; CAST="${BIN}cast"; FORGE="${BIN}forge"
WORK="$(mktemp -d)"

# Chain 207 contracts (docs/deployments/vinuchain-207.json; docs/owner-actions/discount-pilot.md on PR #65).
VINU=0x00c1E515EA9579856304198EFb15f525A0bb50f6
WVC=0xEd8c5530a0A086a12f57275728128a60DFf04230
ROUTER=0x48f450475a8b501A7480C1Fd02935a7327F713Ad
OFM=0xA15770c5692646667c195446996e1fE9D210374c
TD2=0xE86FA507cb7E4E16DA7377baf70845D0016F65E3
POOL=0x5174703D6Ae67c044459bC41E55019A03b52B9cC   # VINU/WVC 1% (fee 10000), a discount pilot pool
DEPLOYER=0x12BD0b15D5010De455DCe7944265Fe1D35a84023
FEE=10000
TIER_TOP=10000000000000000000000000000000          # 10 T VINU: TieredDiscount's 7,500 bps tier
ONE=1000000000000000000

cleanup() { [ -n "${ANVIL_PID:-}" ] && kill "$ANVIL_PID" 2>/dev/null || true; rm -rf "$WORK"; }
trap cleanup EXIT

# Refuse to run against whatever else may already listen on the port (another node would answer
# our calls with its own chain).
if "$CAST" chain-id --rpc-url "$RPC" >/dev/null 2>&1; then
    echo "something already answers on $RPC; set PORT to a free port" >&2; exit 1
fi

if [ -z "${FORK_BLOCK:-}" ]; then
    FORK_BLOCK="$("$CAST" block-number --rpc-url "$FORK_URL")"
fi

"$ANVIL" --fork-url "$FORK_URL" --fork-block-number "$FORK_BLOCK" --hardfork prague \
    --port "$PORT" --silent >"$WORK/anvil.log" 2>&1 &
ANVIL_PID=$!
for _ in $(seq 1 60); do
    "$CAST" chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break
    kill -0 "$ANVIL_PID" 2>/dev/null || { echo "anvil exited:" >&2; cat "$WORK/anvil.log" >&2; exit 1; }
    sleep 1
done
CHAIN_ID="$("$CAST" chain-id --rpc-url "$RPC")"
[ "$CHAIN_ID" = "207" ] || { echo "fork chain id is $CHAIN_ID, expected 207" >&2; exit 1; }

rpc() { "$CAST" rpc --rpc-url "$RPC" "$@" >/dev/null; }
# Read JSON on stdin and print the fields at the given paths (e.g. 0.address), space separated.
# Foundry >= 1.11 wraps --json output as {"schema_version":1,"success":true,"data":...};
# older versions print the value itself.
jget() {
    node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{let j=JSON.parse(s.slice(s.search(/[[{]/)));
if(j&&j.schema_version!==undefined&&'data' in j)j=j.data;
console.log(process.argv.slice(1).map(p=>p.split('.').reduce((o,k)=>o[k],j)).join(' '))})" "$@"
}
newkey() { "$CAST" wallet new --json | jget 0.address 0.private_key; }
read -r TRADER TRADER_PK <<<"$(newkey)"
read -r SESSION SESSION_PK <<<"$(newkey)"
read -r FIXDEP FIXDEP_PK <<<"$(newkey)"
for a in "$TRADER" "$SESSION" "$FIXDEP" "$DEPLOYER"; do rpc anvil_setBalance "$a" 0x56BC75E2D63100000; done # 100 VC

# Give an address an exact VINU balance by writing the token's balance mapping slot.
VINU_SLOT=""
find_vinu_slot() {
    local probe=0x000000000000000000000000000000000000dEaD want=0x0000000000000000000000000000000000000000000000000000000000000123
    for s in $(seq 0 20); do
        local key; key="$("$CAST" index address "$probe" "$s")"
        local old; old="$("$CAST" storage "$VINU" "$key" --rpc-url "$RPC")"
        rpc anvil_setStorageAt "$VINU" "$key" "$want"
        if [ "$("$CAST" call "$VINU" 'balanceOf(address)(uint256)' "$probe" --rpc-url "$RPC" | awk '{print $1}')" = "291" ]; then
            rpc anvil_setStorageAt "$VINU" "$key" "$old"; VINU_SLOT=$s; return 0
        fi
        rpc anvil_setStorageAt "$VINU" "$key" "$old"
    done
    echo "VINU balance slot not found" >&2; exit 1
}
set_vinu() { rpc anvil_setStorageAt "$VINU" "$("$CAST" index address "$1" "$VINU_SLOT")" "$("$CAST" to-uint256 "$2")"; }
find_vinu_slot
set_vinu "$TRADER" "$TIER_TOP"
set_vinu "$SESSION" 0

# Switch on the discount pilot's override for this pool, from the (impersonated) OFM owner.
rpc anvil_impersonateAccount "$DEPLOYER"
"$CAST" send "$OFM" 'setFeeManagerOverride(address,address)' "$POOL" "$TD2" --from "$DEPLOYER" --unlocked --rpc-url "$RPC" >/dev/null
rpc anvil_stopImpersonatingAccount "$DEPLOYER"

# stdin is /dev/null so any unexpected prompt fails fast instead of hanging.
send() { "$CAST" send --rpc-url "$RPC" --json "$@" </dev/null | jget transactionHash; }

# Trader wraps 5 VC.
send --private-key "$TRADER_PK" "$WVC" 'deposit()' --value 5ether >/dev/null

DEADLINE=$(( $("$CAST" block latest -f timestamp --rpc-url "$RPC") + 3600 ))
SWAP_SIG='exactInputSingle((address,address,uint24,address,uint256,uint256,uint256,uint160))'
swap_data() { "$CAST" calldata "$SWAP_SIG" "($WVC,$VINU,$FEE,$TRADER,$DEADLINE,$ONE,0,0)"; }
APPROVE_DATA="$("$CAST" calldata 'approve(address,uint256)' "$ROUTER" "$ONE")"
CALLS="[($WVC,0,$APPROVE_DATA),($ROUTER,0,$(swap_data))]"

# A. Plain self-sent swap from the trader's EOA (no delegation).
send --private-key "$TRADER_PK" "$WVC" 'approve(address,uint256)' "$ROUTER" "$ONE" >/dev/null
TX_A="$(send --private-key "$TRADER_PK" "$ROUTER" "$SWAP_SIG" "($WVC,$VINU,$FEE,$TRADER,$DEADLINE,$ONE,0,0)")"

# Deploy the fixtures (from a separate throwaway key).
# (Relative paths from inside $HERE: Git Bash on Windows does not translate a `path:Contract` argument.)
deploy() {
    (cd "$HERE" && "$FORGE" create "$1" --root . --contracts . --out "$WORK/out" --cache-path "$WORK/cache" \
        --use 0.8.28 --evm-version prague --rpc-url "$RPC" --private-key "$FIXDEP_PK" --broadcast --json "${@:2}" \
        | jget deployedTo)
}
FIXTURE="$(deploy SessionAccountFixture.sol:SessionAccountFixture)"
LINKED="$(deploy LinkedBalanceFixture.sol:LinkedBalanceFixture --constructor-args "$VINU")"

# Delegate the trader's EOA to the fixture with a self-sent type-4 transaction.
TX_DELEGATE="$(send --private-key "$TRADER_PK" --force --auth "$FIXTURE" "$TRADER")"
CODE_AFTER_DELEGATE="$("$CAST" code "$TRADER" --rpc-url "$RPC")"

# B. Self-sent batch: the trader sends a transaction to its own address, running the delegated code.
TX_B="$(send --private-key "$TRADER_PK" "$TRADER" 'execute((address,uint256,bytes)[])' "$CALLS")"

# C. Session key: the trader registers it (self-sent), then the session key sends the batch.
EXPIRY=$(( DEADLINE + 3600 ))
TX_SET_SESSION="$(send --private-key "$TRADER_PK" "$TRADER" 'setSession(address,uint64,address[])' "$SESSION" "$EXPIRY" "[$WVC,$ROUTER]")"
TX_C="$(send --private-key "$SESSION_PK" "$TRADER" 'executeAsSession((address,uint256,bytes)[])' "$CALLS")"

# D. Same as C after 10 T VINU is written into the session key's balance.
set_vinu "$SESSION" "$TIER_TOP"
TX_D="$(send --private-key "$SESSION_PK" "$TRADER" 'executeAsSession((address,uint256,bytes)[])' "$CALLS")"

# F. Protocol change on the fork: the TieredDiscount owner points `token` at the linked-balance view
#    (same tier table), the session key holds 0 VINU again, and the trader links it.
set_vinu "$SESSION" 0
TD_THRESHOLDS="[$(for i in 0 1 2 3 4; do "$CAST" call "$TD2" 'thresholds(uint256)(uint256)' "$i" --rpc-url "$RPC" | awk '{print $1}'; done | tr -d "\r" | paste -sd, -)]"
TD_DISCOUNTS="[$(for i in 0 1 2 3 4; do "$CAST" call "$TD2" 'discounts(uint256)(uint16)' "$i" --rpc-url "$RPC"; done | tr -d "\r" | paste -sd, -)]"
rpc anvil_impersonateAccount "$DEPLOYER"
"$CAST" send "$TD2" 'updateInfo(address,uint256[],uint16[])' "$LINKED" "$TD_THRESHOLDS" "$TD_DISCOUNTS" \
    --from "$DEPLOYER" --unlocked --rpc-url "$RPC" >/dev/null
rpc anvil_stopImpersonatingAccount "$DEPLOYER"
TX_LINK="$(send --private-key "$TRADER_PK" "$LINKED" 'link(address)' "$SESSION")"
TX_F="$(send --private-key "$SESSION_PK" "$TRADER" 'executeAsSession((address,uint256,bytes)[])' "$CALLS")"

# E. Remove the delegation: the trader self-sends a type-4 transaction delegating to the zero address.
TX_REVOKE="$(send --private-key "$TRADER_PK" --force --auth 0x0000000000000000000000000000000000000000 "$TRADER")"
CODE_AFTER_REVOKE="$("$CAST" code "$TRADER" --rpc-url "$RPC")"
TX_E="$(send --private-key "$SESSION_PK" "$TRADER" 'executeAsSession((address,uint256,bytes)[])' "$CALLS")"

# Collect receipts and call traces for every transaction, then summarise.
for t in A DELEGATE B SET_SESSION C D LINK F REVOKE E; do
    h="TX_$t"; h="${!h}"
    "$CAST" receipt "$h" --json --rpc-url "$RPC" >"$WORK/receipt-$t.json"
    "$CAST" rpc debug_traceTransaction "$h" '{"tracer":"callTracer","tracerConfig":{"withLog":true}}' --rpc-url "$RPC" >"$WORK/trace-$t.json"
    "$CAST" tx "$h" --json --rpc-url "$RPC" >"$WORK/tx-$t.json"
done

node "$HERE/summarize.js" "$WORK" "$OUT" <<EOF
{"forkHost":"$(node -e 'console.log(new URL(process.argv[1]).host)' "$FORK_URL")","forkBlock":$FORK_BLOCK,"chainId":$CHAIN_ID,
 "anvil":"$("$ANVIL" --version | head -1)","hardfork":"prague",
 "addresses":{"trader":"$TRADER","sessionKey":"$SESSION","fixture":"$FIXTURE","linkedBalanceFixture":"$LINKED","vinu":"$VINU","wvc":"$WVC",
   "router":"$ROUTER","overridableFeeManager":"$OFM","tieredDiscount2":"$TD2","pool":"$POOL","deployerEoa":"$DEPLOYER"},
 "poolFee":$FEE,"tierThresholds":"$TD_THRESHOLDS","tierDiscounts":"$TD_DISCOUNTS","vinuBalanceSlot":$VINU_SLOT,"traderVinu":"$TIER_TOP",
 "codeAfterDelegate":"$CODE_AFTER_DELEGATE","codeAfterRevoke":"$CODE_AFTER_REVOKE",
 "selectors":{"computeFee":"$("$CAST" sig 'computeFee(uint24)')"},
 "topics":{"executed":"$("$CAST" keccak 'Executed(address,address,uint256)')","transfer":"$("$CAST" keccak 'Transfer(address,address,uint256)')"}}
EOF
echo "wrote $OUT"
