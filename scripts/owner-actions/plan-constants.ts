// The migration plan's fixed parts, shared by migration.ts (which generates from them),
// check.ts and audit.ts (which verify generated files against them, never against
// what migration.ts happened to write).
import { ABI, ADDR } from './lib'
import { PILOT_DISCOUNT, TIERS_A, TIERS_B, Tier } from './pilot-constants'

export type Status = 'live' | 'pilot' | 'abandoned' | 'other-product'

// Every contract the deployer EOA owned at survey time, by role. A contract the EOA owns
// that is not listed here aborts migration.ts: classify it first.
export const ROLE: Record<string, { name: string; status: Status }> = {
    [ADDR.tieredUnreferenced]: { name: 'TieredDiscount #2 (unreferenced; pilot instance)', status: 'pilot' },
    [ADDR.ofm]: { name: 'OverridableFeeManager (routes all current-factory pools)', status: 'live' },
    [ADDR.tieredLegacy]: { name: 'TieredDiscount #1 (immutable feeManager of the 6 legacy pools)', status: 'live' },
    [ADDR.controller]: { name: 'Controller (owns current factory 0xd74d...3EEe)', status: 'live' },
    [ADDR.legacyController]: { name: 'Legacy Controller (owns legacy factories 0x822F...5939 and 0x9070...54C5)', status: 'live' },
    '0x80eC2B3D1540e821eA39Bfad64E5F085280D73D3': { name: 'Controller, abandoned generation (nonce 0)', status: 'abandoned' },
    '0x437623BB855375031eeC8e604613f0C7ee5A3682': { name: 'Controller, abandoned generation (nonce 4)', status: 'abandoned' },
    '0x0FF7fe919b73001c58Df1366b26678B9FA406E61': { name: 'TieredDiscount, abandoned generation (nonce 11)', status: 'abandoned' },
    '0x2534D552942fda31B45845c7Eab7C587999D17b9': { name: 'Controller, abandoned generation (nonce 32)', status: 'abandoned' },
    '0x5Ad5Ee945f9369Dee868E713C209884f662c8773': { name: 'TieredDiscount, abandoned generation (nonce 39)', status: 'abandoned' },
    '0x71c3698d3F454f24EA85eb6657988C09Abd91A85': { name: 'Controller, abandoned generation (nonce 65)', status: 'abandoned' },
    '0x43ee0DA720f86E3C65556b97672Fb7269631e8B9': { name: 'TieredDiscount, abandoned generation (nonce 72)', status: 'abandoned' },
    '0x92f0b30d68f6D59d72e0Ab9542d252D5B08911E9': { name: 'Controller, abandoned Dec-2024 rehearsal (nonce 231)', status: 'abandoned' },
    '0x04F806E320705aAD4F9B3aFb126571C768Ff3edb': { name: 'TieredDiscount, abandoned Dec-2024 rehearsal (nonce 238)', status: 'abandoned' },
    '0xb35A86BdC32683C07Dd65449D2BdD45736FB5345': { name: 'Controller, abandoned Dec-2024 rehearsal (nonce 240)', status: 'abandoned' },
    '0xfd1854E205a5C39720320a2C92f75aa0b92A319A': { name: 'TieredDiscount, abandoned Dec-2024 rehearsal (nonce 247)', status: 'abandoned' },
    '0x122B5f5347aC4456A9E7BdC6610B4d2214f81199': { name: 'OverridableFeeManager, abandoned Dec-2024 rehearsal (nonce 249)', status: 'abandoned' },
    '0xcA396A95E0EB8B6804e25F9db131780a60564047': { name: 'VinuNFT Marketplace (VinuNFT-Backend deployments/vinuchain-207.json)', status: 'other-product' },
    // bytecode carries VinuEarn/contracts/VinuEarnFactory.sol's deployTokenPool (0x5f957307) and deployLpPool (0x7f4e2088)
    '0xd6b0fAc41dA0298e1804ea4AF56AE986a37b4cb9': { name: 'VinuEarnFactory (VinuEarn staking; nonce 142)', status: 'other-product' },
}
export const MIGRATED = (s: Status) => s === 'live' || s === 'pilot' || s === 'abandoned'

// Execution order of the live contracts (canary target first); the abandoned ones follow in ROLE order.
const LIVE_ORDER = [ADDR.tieredUnreferenced, ADDR.ofm, ADDR.tieredLegacy, ADDR.controller, ADDR.legacyController]
/** The 17 EOA transferOwnership targets, in the order they must be sent. */
export const MIGRATION_ORDER: string[] = [
    ...LIVE_ORDER,
    ...Object.entries(ROLE).filter(([, r]) => r.status === 'abandoned').map(([a]) => a),
]

// The canary: TieredDiscount #2 updateInfo, either table B or the table-A no-op.
export const encUpdate = (t: Tier[]) => ABI.tiered.encodeFunctionData('updateInfo', [ADDR.VINU, t.map(x => x.threshold), t.map(x => x.discountBps)])
export const CANARY = { to: PILOT_DISCOUNT, B: encUpdate(TIERS_B), A: encUpdate(TIERS_A) }

// Files migration.ts owns in docs/owner-actions/vinusafe/ (it replaces only these).
export const GENERATED_SAFE_FILE = /^(0\d|01alt|9\d)-(canary|pilot)-[0-9a-z-]+\.json$/i
