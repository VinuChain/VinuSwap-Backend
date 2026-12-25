// Handover tooling that needs no fork (spec §9.3): the Safe acceptance template has the fields step 4 requires, and the
// validator has two outcomes: it passes only when every check agrees, and any difference, failed read or error stops
// the handover. It reads state at one block hash and no event logs. The strict reader's own formats are in
// strict-rpc.spec.ts; the standard-JSON verification input is checked in verify-input.spec.ts.
// The fork rehearsal of the whole handover is handover.fork.spec.ts.
import fs from 'fs'
import os from 'os'
import path from 'path'
import { expect } from 'chai'
import { artifacts, ethers, network } from 'hardhat'
import { utils } from 'ethers'
import { TEMPLATE_PATH, SELECTORS, EXPECTED, KEY_COMPROMISE, MAYBE_SENT, STEP2_NEXT, STEP2_NOT_SENT, STEP3_CHECK, UNDECIDED_SENT, artifactInfo, errorText, localSafeTxHash, sendStep, signerCall, step3NotSent, checkDeployment, deploy, waitSent, creationData, deployTxChecks, networkReader, nominate, postDeployReads, preDeployComparison, resumeDeployment, rpcSource, simulateAcceptance, stateChecks, validateSafeTx } from '../../scripts/limit-orders/handover-lib'
import { advice, cli, errorAdvice, runSafeAcceptance } from '../../scripts/limit-orders/safe-acceptance'
import { HANG_BEFORE_HASH, refuseSend, runDeploy } from '../../scripts/limit-orders/deploy'
import { StrictReader, Transport, eip1193Transport } from '../../scripts/limit-orders/strict-rpc'
import { ProviderError } from 'hardhat/internal/core/providers/errors'
import { deployStack } from './shared/fixture'

describe('LimitOrderSettlement handover artefacts', function () {
  this.timeout(600_000)

  it('the Safe acceptance template is a value-0 CALL of acceptOwnership() from VinuSafe with no refund', () => {
    const t = JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8'))
    expect(t.chainId).to.equal(207)
    expect(t.safe).to.equal(EXPECTED.vinuSafe)
    expect(t.data).to.equal(SELECTORS.acceptOwnership)
    expect(t).to.include({ value: '0', operation: 0, safeTxGas: '0', baseGas: '0', gasPrice: '0' })
    expect(t.gasToken).to.equal('0x0000000000000000000000000000000000000000')
    expect(t.refundReceiver).to.equal('0x0000000000000000000000000000000000000000')
    expect(t.nonceRule).to.match(/VinuSafe\.nonce\(\)/)
  })

  // The local Hardhat network through the same strict reader the CLI uses.
  const local = () => new StrictReader(eip1193Transport(network.provider))

  // A scripted chain-207 node, answering raw JSON-RPC: the audited runtime at AT with the expected immutables (router,
  // WVC, factory, deploy block 100), created by TX from the Deployer EOA with the audited input in block 100, VinuSafe
  // nominated, and the snapshot at block 150. Each test overrides only what it tests; a function answer may throw, as a
  // failed request would, and a view answer { raw } is returned as those bytes. `seen` records the block every state
  // read named. It answers no eth_getLogs: the validator reads no event logs, so such a request fails the test.
  const AT = '0x00000000000000000000000000000000000000A7'
  const TX = utils.hexZeroPad('0x07', 32)
  const H = (n: number) => utils.hexZeroPad(utils.hexValue(n), 32)
  const PIN = { blockHash: H(150), requireCanonical: true }
  // The hash of the acceptance of AT at Safe nonce 5 on chain 207, as the live VinuSafe's own getTransactionHash
  // returned it (eth_call at block 15,729,595, 2026-12-25): the reference for the locally computed hash.
  const SAFE_HASH = '0x4a5fa8bdd1dc623e32dbcc3a938a0839356ebe93c7fa5effddb11736de569c02'
  const timeout = () => Object.assign(new Error('timeout'), { code: 'TIMEOUT' })
  const zero = ethers.constants.AddressZero
  let lo: utils.Interface
  const SAFE_I = new utils.Interface([
    'function nonce() view returns (uint256)',
    'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
  ])
  const ROUTER_I = new utils.Interface(['function WETH9() view returns (address)', 'function factory() view returns (address)'])
  const ACCEPTED: Record<string, any> = { owner: EXPECTED.vinuSafe, pendingOwner: zero }
  // The audited runtime with each immutable's references filled in: the code a chain-207 deployment would hold.
  const IMMUTABLES = () => ({ ROUTER: EXPECTED.router, WVC: EXPECTED.wvc, FACTORY: EXPECTED.factory, DEPLOY_BLOCK: 100 } as Record<string, string | number>)
  async function runtime(values: Record<string, string | number>, perRef: (name: string, i: number, v: string | number) => string | number = (_n, _i, v) => v) {
    const info = await artifactInfo()
    const code = utils.arrayify(info.deployedBytecode)
    for (const [id, refs] of Object.entries(info.immutableReferences)) {
      const name = info.immutableNames[id]
      refs.forEach((ref, i) => code.set(utils.arrayify(utils.hexZeroPad(utils.hexlify(perRef(name, i, values[name])), 32)), ref.start))
    }
    return utils.hexlify(code)
  }
  let CODE: string
  let APPROVED: string // this checkout's creation bytecode hash, as an approved one
  before(async () => {
    lo = new utils.Interface((await artifacts.readArtifact('LimitOrderSettlement')).abi)
    CODE = await runtime(IMMUTABLES())
    APPROVED = (await artifactInfo()).bytecodeHash
    const info = await artifactInfo()
    expect(Object.values(info.immutableNames).sort()).to.deep.equal(['DEPLOY_BLOCK', 'FACTORY', 'ROUTER', 'WVC'])
  })
  async function chain(over: Record<string, any> = {}) {
    const a: Record<string, any> = {
      chainId: 207,
      tx: { hash: TX, from: EXPECTED.deployer.toLowerCase(), to: null, input: await creationData(), blockNumber: '0x64', blockHash: H(100) },
      receipt: { transactionHash: TX, contractAddress: AT.toLowerCase(), status: '0x1', blockNumber: '0x64', blockHash: H(100) },
      code: CODE,
      blockNumber: 150,
      blockHash: (n: number) => H(n),
      ROUTER: EXPECTED.router, WVC: EXPECTED.wvc, FACTORY: EXPECTED.factory, DEPLOY_BLOCK: 100,
      owner: EXPECTED.deployer, pendingOwner: EXPECTED.vinuSafe, paused: true, nextOrderId: 1,
      nonce: 5, safeTxHash: SAFE_HASH, acceptance: '0x', WETH9: EXPECTED.wvc, factory: EXPECTED.factory, txCount: 7,
      ...over,
    }
    const v = (k: string, ...args: any[]) => (typeof a[k] === 'function' ? a[k](...args) : a[k])
    const seen = { blocks: [] as unknown[], calls: 0, requests: 0 }
    const transport = {
      async request(method: string, params: any[]): Promise<unknown> {
        seen.requests++
        switch (method) {
          case 'eth_chainId': return utils.hexValue(v('chainId'))
          case 'eth_blockNumber': return utils.hexValue(v('blockNumber'))
          case 'eth_getBlockByNumber': return { number: params[0], hash: v('blockHash', Number(params[0])), timestamp: utils.hexValue(1_000_000 + Number(params[0])) }
          case 'eth_getTransactionCount': return utils.hexValue(v('txCount', params[1]))
          case 'eth_getTransactionByHash': {
            const t = v('tx')
            return t && { nonce: '0x7', ...t } // deployed at nonce 7
          }
          case 'eth_getTransactionReceipt': return v('receipt')
          case 'eth_getCode': seen.blocks.push(params[1]); return v('code')
          case 'eth_call': {
            const [t, block] = params
            seen.blocks.push(block)
            seen.calls++
            if (t.data === SELECTORS.acceptOwnership && t.from === EXPECTED.vinuSafe) return v('acceptance')
            if (utils.getAddress(t.to) === EXPECTED.vinuSafe) {
              const f = SAFE_I.getFunction(t.data.slice(0, 10))
              return SAFE_I.encodeFunctionResult(f, [v(f.name === 'nonce' ? 'nonce' : 'safeTxHash', block.blockHash)])
            }
            if (utils.getAddress(t.to) === EXPECTED.router) {
              const f = ROUTER_I.getFunction(t.data.slice(0, 10))
              return ROUTER_I.encodeFunctionResult(f, [v(f.name)])
            }
            const f = lo.getFunction(t.data.slice(0, 10))
            const value = v(f.name)
            return value && typeof value === 'object' && 'raw' in value ? value.raw : lo.encodeFunctionResult(f, [value])
          }
        }
        throw new Error(`unexpected ${method}`)
      },
    }
    return { r: new StrictReader(transport), seen }
  }
  const file = () => ({ ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')), to: AT, nonce: '5', safeTxHash: SAFE_HASH })
  const template = () => JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8'))
  const snap150 = { number: 150, hash: H(150), timestamp: 1_000_150 }

  it('the acceptance simulation passes only on empty return data at the given block and stops on anything else', async () => {
    const s = await deployStack()
    const at = s.settlement.address
    // A real revert on this network: VinuSafe is not the pending owner yet.
    const reverted = await simulateAcceptance(local(), at, await local().block())
    expect(reverted.callOk).to.equal(false)
    expect(reverted.problem).to.match(/^eth_call of acceptOwnership\(\) from VinuSafe failed /)
    // A real success once VinuSafe is nominated.
    await (await s.settlement.connect(s.owner).transferOwnership(EXPECTED.vinuSafe)).wait()
    expect(await simulateAcceptance(local(), at, await local().block())).to.deep.equal({ callOk: true })
    // Return data, a malformed answer, or any error stops it; it ran at the snapshot block, by hash.
    const cases: [unknown, RegExp][] = [
      ['0x01', /returned data \(1 bytes\), expected none$/],
      ['0x00', /returned data \(1 bytes\), expected none$/],
      ...[null, '0x1', '', 'reverted', 1, {}].map((bad) => [bad, /failed \(RPC_MALFORMED\): eth_call: .* is not byte data/] as [unknown, RegExp]),
      ...[new ProviderError('execution reverted', -32000), new ProviderError('Too Many Requests', -32005), timeout()].map((e) => [() => { throw e }, / failed \(/] as [unknown, RegExp]),
    ]
    for (const [acceptance, re] of cases) {
      const c = await chain({ acceptance })
      const r = await simulateAcceptance(c.r, AT, snap150)
      expect(r.callOk, String(acceptance)).to.equal(false)
      expect(r.problem, String(acceptance)).to.match(re)
      expect(c.seen.blocks).to.deep.equal([PIN])
    }
  })

  it('a deploy transaction that is not this settlement\'s audited, canonical creation is a problem', async () => {
    const s = await deployStack()
    const at = s.settlement.address
    // Its own creation: the sender and the input (local addresses and owner, not the chain-207 constructor arguments)
    // differ, and the block is known.
    const own = await deployTxChecks(local(), at, s.settlement.deployTransaction.hash)
    expect(own.block).to.equal((await s.settlement.deployTransaction.wait()).blockNumber)
    expect(own.problems).to.deep.equal([
      `deploy transaction sent by ${s.owner.address}, not the Deployer EOA`,
      'deploy transaction input != audited creation code + expected constructor arguments',
    ])
    // Another contract's creation, a call, and an unknown hash.
    const other = await deployTxChecks(local(), at, s.tokenA.deployTransaction.hash)
    expect(other.problems).to.include(`deploy transaction created ${s.tokenA.address}, not ${at}`)
    const call = (await (await s.settlement.connect(s.owner).pause()).wait()).transactionHash
    expect((await deployTxChecks(local(), at, call)).problems).to.include('deploy transaction is not a contract creation')
    const unknown = utils.hexZeroPad('0x01', 32)
    expect(await deployTxChecks(local(), at, unknown)).to.deep.equal({ problems: [`deploy transaction ${unknown} not found`] })
    // A missing or malformed hash is refused before any check runs.
    for (const bad of [undefined, '', '0x1234']) {
      await deployTxChecks(local(), at, bad as any).then(
        () => expect.fail(`accepted ${bad}`),
        (e) => expect(e.message).to.match(/set LO_DEPLOY_TX/)
      )
    }
    // The node's answers must be the transaction asked for, agree on its block, and that block must be canonical.
    expect((await deployTxChecks((await chain()).r, AT, TX)).problems).to.deep.equal([])
    const other32 = utils.hexZeroPad('0x08', 32)
    const tx = { hash: TX, from: EXPECTED.deployer.toLowerCase(), to: null, input: await creationData(), blockNumber: '0x64', blockHash: H(100) }
    const identity: [Record<string, any>, string[]][] = [
      [{ tx: { ...tx, hash: other32 } }, [`the transaction lookup for ${TX} returned ${other32}`]],
      [{ receipt: { transactionHash: other32, contractAddress: AT, status: '0x1', blockNumber: '0x64', blockHash: H(100) } }, [`the receipt lookup for ${TX} returned ${other32}`]],
      [{ tx: { ...tx, blockNumber: '0x65', blockHash: H(101) } }, ['the deploy transaction and its receipt disagree on the block']],
      // Either half alone is a disagreement.
      [{ tx: { ...tx, blockNumber: '0x65' } }, ['the deploy transaction and its receipt disagree on the block']],
      [{ tx: { ...tx, blockHash: H(101) } }, ['the deploy transaction and its receipt disagree on the block']],
      [{ tx: { ...tx, blockNumber: null, blockHash: null } }, ['the deploy transaction and its receipt disagree on the block']],
      [{ blockHash: (n: number) => (n === 100 ? H(100100) : H(n)) }, ["the deploy transaction's block 100 is not the canonical block at that height"]],
    ]
    for (const [over, problems] of identity) {
      expect((await deployTxChecks((await chain(over)).r, AT, TX)).problems, JSON.stringify(over)).to.deep.equal(problems)
    }
  })

  it('the operator advice is nothing on a pass and STOP on any problem', () => {
    expect(advice({ ok: true, problems: [] }, false)).to.equal(undefined)
    expect(advice({ ok: true, problems: [] }, true)).to.equal(undefined)
    const pre = advice({ ok: false, problems: ['x'] }, false)!
    expect(pre).to.match(/^STOP: a pre-accept check failed\. Do not sign or execute\. Only if every reason is a wrong input, a stale file, a failed request, a node that is behind or a step not yet run, /)
    // An unpaused contract or a placed order is an incident first, as at step 2.
    expect(pre).to.match(/Otherwise follow §9\.3 step 4: if the reasons show the contract unpaused or an order placed, the Deployer EOA first pauses it and checks paused\(\) == true, and any order follows §9\.4 steps 2-3; then abandon this deployment and restart from step 1\. If nobody on the team can explain an unpause, an order placed, or a transaction that replaced the deployment or the nomination, treat the Deployer EOA's key as compromised: /)
    expect(advice({ ok: false, problems: ['x'], file: 'accept.json' }, false)).to.match(/^STOP: a pre-accept check failed\. Do not sign or execute accept\.json\. Only if /)
    const post = advice({ ok: false, problems: ['x'] }, true)!
    expect(post).to.match(/^STOP: a post-acceptance check failed\. Do not publish and do not unpause\. Only if every reason is a wrong input, a failed request or a node that is behind, /)
    // Before the acceptance has executed the Safe cannot pause: the advice names whoever owns the contract.
    const byOwner = 'the account that owner() names (the Safe once the acceptance has executed, otherwise still the Deployer EOA)'
    expect(post).to.contain(`Otherwise follow §9.3 step 4: if it is unpaused, pause it from ${byOwner} and check paused() == true, `)
    expect(errorAdvice(true)).to.contain(`a listed paused() != true means pause it now, from ${byOwner}.`)
    // A reason that shows only an untrustworthy RPC leads to another RPC, before anything is abandoned.
    for (const [text, nothing] of [[pre, 'sign nothing'], [errorAdvice(false), 'sign nothing'], [advice({ ok: false, problems: ['x'], file: 'f' }, false)!, 'sign nothing'], [post, 'publish nothing'], [errorAdvice(true), 'publish nothing']]) {
      expect(text).to.match(new RegExp(`If a reason is an RPC that contradicts itself.*${nothing}, repeat the run on another RPC \\(VINUSWAP_RPC_URL\\), and decide from that run\\. If there is no other RPC, ${nothing} and abandon nothing until .* Otherwise follow §9\\.3 step 4`))
      for (const reason of ['a lookup that returned another transaction or block', 'a deploy transaction and receipt that disagree on the block', 'a deploy block that is not the canonical one', 'a block that changed hash']) expect(text).to.contain(reason)
      if (nothing === 'sign nothing') for (const reason of ["another transaction's hash", 'one hash for two blocks', 'a latest block that went back']) expect(text).to.contain(reason)
    }
    // An unpause, order or replacement that nobody on the team can explain ends the key's use, in every phase.
    expect(KEY_COMPROMISE).to.match(/do not deploy again until a new Deployer EOA is in the spec and in handover-lib\.ts's EXPECTED\.$/)
    for (const text of [pre, post, errorAdvice(false), errorAdvice(true), STEP2_NEXT, STEP3_CHECK]) expect(text.endsWith(KEY_COMPROMISE), text).to.equal(true)
    // A run that did not complete gets the same per-phase rule over the error and the problems it carries.
    expect(errorAdvice(false)).to.match(/^STOP: the check did not complete\. Do not sign or execute any file, one written earlier included\. .*Only if every reason is a wrong input, a stale file, a failed request, a node that is behind or a step not yet run, .*abandon this deployment/)
    expect(errorAdvice(true)).to.match(/^STOP: the check did not complete\. Do not publish and do not unpause\. .*pause it now, .*Only if every reason is a wrong input, a failed request or a node that is behind, /)
  })

  it('the state checks report every difference as a problem, in either phase', async () => {
    // The scripted chain passes as it stands, in each phase, so each case below changes only what it tests.
    expect((await stateChecks((await chain()).r, AT, TX, 'pre-accept')).problems).to.deep.equal([])
    const accepted = await stateChecks((await chain(ACCEPTED)).r, AT, TX, 'post-accept')
    expect(accepted.problems).to.deep.equal([])
    let hashReads = 0
    const pre: [Record<string, any>, (string | RegExp)[]][] = [
      [{ tx: { hash: TX, from: EXPECTED.deployer, to: null, input: '0x00', blockNumber: '0x64', blockHash: H(100) } }, ['deploy transaction input != audited creation code + expected constructor arguments']],
      [{ tx: { hash: TX, from: EXPECTED.router, to: null, input: await creationData(), blockNumber: '0x64', blockHash: H(100) } }, [`deploy transaction sent by ${EXPECTED.router}, not the Deployer EOA`]],
      [{ tx: { hash: TX, from: EXPECTED.deployer, to: AT, input: await creationData(), blockNumber: '0x64', blockHash: H(100) } }, ['deploy transaction is not a contract creation']],
      [{ receipt: { transactionHash: TX, contractAddress: EXPECTED.router, status: '0x1', blockNumber: '0x64', blockHash: H(100) } }, [`deploy transaction created ${EXPECTED.router}, not ${AT}`]],
      [{ tx: null }, [`deploy transaction ${TX} not found`]],
      [{ receipt: null }, [`no receipt for deploy transaction ${TX}`]],
      // A snapshot before the deployment: nothing after it can be judged.
      [{ blockNumber: 99 }, ["the node is behind: snapshot block 99 precedes the deploy transaction's block 100"]],
      // No code, or other code: the getters may not exist, so the checks stop there.
      [{ code: '0x' }, ['runtime code differs from the artifact']],
      [{ code: '0x', receipt: { transactionHash: TX, contractAddress: AT, status: '0x0', blockNumber: '0x64', blockHash: H(100) } }, ['deploy transaction reverted', 'runtime code differs from the artifact']],
      [{ code: '0x6000' }, ['runtime code differs from the artifact']],
      [{ ROUTER: EXPECTED.wvc }, ['ROUTER()']],
      // The runtime's immutables are compared with the expected wiring and the deploy block; every reference to one
      // immutable must hold the same value, or the code is not the artifact.
      [{ code: await runtime({ ...IMMUTABLES(), ROUTER: EXPECTED.wvc }) }, ["the runtime's ROUTER immutable != the expected ROUTER"]],
      [{ code: await runtime({ ...IMMUTABLES(), WVC: EXPECTED.factory, FACTORY: EXPECTED.wvc }) }, ["the runtime's WVC immutable != the expected WVC", "the runtime's FACTORY immutable != the expected FACTORY"]],
      [{ code: await runtime({ ...IMMUTABLES(), DEPLOY_BLOCK: 101 }) }, ["the runtime's DEPLOY_BLOCK immutable != the expected deploy block"]],
      [{ code: await runtime(IMMUTABLES(), (n, i, v) => (n === 'ROUTER' && i === 1 ? EXPECTED.wvc : v)) }, ['runtime code differs from the artifact']],
      [{ WVC: EXPECTED.router, FACTORY: EXPECTED.router }, ['WVC()', 'FACTORY()']],
      [{ DEPLOY_BLOCK: 99 }, ["DEPLOY_BLOCK() 99 != the deploy transaction's block 100"]],
      [{ DEPLOY_BLOCK: 151 }, ["DEPLOY_BLOCK() 151 != the deploy transaction's block 100"]],
      // The deploy transaction's block must be the canonical block at its height.
      [{ blockHash: (n: number) => (n === 100 ? H(100100) : H(n)) }, ["the deploy transaction's block 100 is not the canonical block at that height"]],
      // An order placed, or the contract unpaused, at the snapshot.
      [{ nextOrderId: 2 }, ['nextOrderId() == 2, expected 1']],
      [{ paused: false }, ['paused() != true']],
      // The other phase's ownership, or no nomination yet, stops the pre-accept checks.
      [ACCEPTED, ['owner() != Deployer EOA', 'pendingOwner() != VinuSafe']],
      [{ pendingOwner: zero }, ['pendingOwner() != VinuSafe']],
      [{ owner: EXPECTED.router }, ['owner() != Deployer EOA']],
      // The snapshot block changed hash while the checks ran (a reorg, or a second backend on another branch).
      [{ blockHash: (n: number) => (n === 150 && hashReads++ > 0 ? H(150150) : H(n)) }, [`block 150 changed hash during the checks (${H(150)} then ${H(150150)})`]],
    ]
    const same = (got: string[], want: (string | RegExp)[], label: string) => {
      expect(got, `${JSON.stringify(got)} for ${label}`).to.have.length(want.length)
      want.forEach((w, i) => (typeof w === 'string' ? expect(got[i], label).to.equal(w) : expect(got[i], label).to.match(w)))
    }
    for (const [over, problems] of pre as [Record<string, any>, (string | RegExp)[]][]) {
      hashReads = 0
      same((await stateChecks((await chain(over)).r, AT, TX, 'pre-accept')).problems, problems, JSON.stringify(over).slice(0, 300))
    }
    const post: [Record<string, any>, (string | RegExp)[]][] = [
      [{}, ['owner() != VinuSafe', 'pendingOwner() != 0']], // the acceptance has not executed
      [{ ...ACCEPTED, owner: EXPECTED.deployer }, ['owner() != VinuSafe']],
      [{ ...ACCEPTED, pendingOwner: EXPECTED.vinuSafe }, ['pendingOwner() != 0']],
      [{ ...ACCEPTED, paused: false }, ['paused() != true']],
      [{ ...ACCEPTED, nextOrderId: 2 }, ['nextOrderId() == 2, expected 1']],
      [{ ...ACCEPTED, tx: { hash: TX, from: EXPECTED.deployer, to: null, input: '0x00', blockNumber: '0x64', blockHash: H(100) } }, ['deploy transaction input != audited creation code + expected constructor arguments']],
    ]
    for (const [over, problems] of post as [Record<string, any>, (string | RegExp)[]][]) {
      const c = await chain(over)
      same((await stateChecks(c.r, AT, TX, 'post-accept')).problems, problems, JSON.stringify(over).slice(0, 300))
      // The CLI's post-accept run is the same checks, and it stops on them.
      const cli = await runSafeAcceptance((await chain(over)).r, { approvedBytecodeHash: APPROVED, settlement: AT, deployTx: TX, phase: 'post-accept' })
      expect(cli).to.deep.include({ ok: false, mode: 'post-accept' })
      same(cli.problems, problems, 'cli')
      expect(advice(cli, true)).to.match(/^STOP/)
    }
  })

  it('every state read names the snapshot block by hash, and no event log is read', async () => {
    const c = await chain()
    const s = await stateChecks(c.r, AT, TX, 'pre-accept')
    expect(s.problems).to.deep.equal([])
    expect(c.seen.blocks.length).to.equal(9) // code, ROUTER, WVC, FACTORY, DEPLOY_BLOCK, owner, pendingOwner, paused, nextOrderId
    for (const b of c.seen.blocks) expect(b).to.deep.equal(PIN)
    expect(s.reads).to.deep.include({ block: 150, blockHash: H(150), blockTime: new Date(1_000_150_000).toISOString() })
    // The scripted node refuses eth_getLogs, so every pass in this file also shows that no log was read.
  })

  it('a read that fails stops every check, carrying the problems found before it, and nothing can pass', async () => {
    const fail = () => { throw timeout() }
    const reads = ['tx', 'receipt', 'code', 'blockNumber', 'blockHash', 'ROUTER', 'WVC', 'FACTORY', 'DEPLOY_BLOCK', 'owner', 'pendingOwner', 'paused', 'nextOrderId']
    for (const k of reads) {
      const over = { [k]: fail }
      await stateChecks((await chain(over)).r, AT, TX, 'pre-accept').then(() => expect.fail(`${k}: passed`), (e) => expect(e.code, k).to.equal('TIMEOUT'))
      await runSafeAcceptance((await chain({ ...ACCEPTED, ...over })).r, { approvedBytecodeHash: APPROVED, settlement: AT, deployTx: TX, phase: 'post-accept' })
        .then(() => expect.fail(`${k}: post-accept passed`), (e) => expect(e.code, k).to.equal('TIMEOUT'))
      await validateSafeTx((await chain(over)).r, file(), template(), AT, { deployTx: TX }).then(() => expect.fail(`${k}: validation passed`), (e) => expect(e.code, k).to.equal('TIMEOUT'))
    }
    for (const k of ['nonce', 'safeTxHash']) {
      await validateSafeTx((await chain({ [k]: fail })).r, file(), template(), AT, { deployTx: TX }).then(() => expect.fail(`${k}: passed`), (e) => expect(e.code, k).to.equal('TIMEOUT'))
    }
    // An unpaused contract seen after acceptance, then a failed read: the STOP still names what was seen.
    const seenThenFail = await runSafeAcceptance((await chain({ ...ACCEPTED, paused: false, nextOrderId: fail })).r, { approvedBytecodeHash: APPROVED, settlement: AT, deployTx: TX, phase: 'post-accept' }).catch((e) => e)
    expect(seenThenFail).to.be.instanceOf(Error)
    expect(seenThenFail.code).to.equal('TIMEOUT')
    expect(seenThenFail.message).to.equal('timeout [problems found before this failure: paused() != true]')
    // A malformed answer is a failed read too (strict-rpc.spec.ts covers each format): here a bool encoded as 2.
    await stateChecks((await chain({ paused: { raw: utils.hexZeroPad('0x02', 32) } })).r, AT, TX, 'pre-accept').then(
      () => expect.fail('passed'),
      (e) => {
        expect(e.code).to.equal('RPC_MALFORMED')
        expect(e.message).to.match(/^eth_call: paused\(\) returned non-canonical data/)
      }
    )
    // The problems found before a failure survive it, wherever it happens: inside the deploy-transaction checks (the
    // canonical-block read, the receipt) and inside the code checks (a getter after an immutable).
    const carried: [Record<string, any>, string][] = [
      [{ tx: { hash: TX, from: EXPECTED.router.toLowerCase(), to: null, input: await creationData(), blockNumber: '0x64', blockHash: H(100) }, blockHash: fail }, `deploy transaction sent by ${EXPECTED.router}, not the Deployer EOA`],
      [{ tx: { hash: TX, from: EXPECTED.router.toLowerCase(), to: null, input: await creationData(), blockNumber: '0x64', blockHash: H(100) }, receipt: fail }, `deploy transaction sent by ${EXPECTED.router}, not the Deployer EOA`],
      [{ code: await runtime({ ...IMMUTABLES(), ROUTER: EXPECTED.wvc }), ROUTER: fail }, "the runtime's ROUTER immutable != the expected ROUTER"],
    ]
    for (const [over, found] of carried) {
      const e = await stateChecks((await chain(over)).r, AT, TX, 'pre-accept').then(() => expect.fail('passed'), (x) => x)
      expect(e.code, found).to.equal('TIMEOUT')
      expect(e.message, found).to.equal(`timeout [problems found before this failure: ${found}]`)
    }
  })

  it('the state carries safety: an order placed or an unpause stops every phase, with no log read', async () => {
    // nextOrderId is written only at its initialiser (= 1) and by placeOrder's nextOrderId++, and paused only by
    // pause/unpause (handover README), so the state reads catch either without any event log.
    const cases: [Record<string, any>, string][] = [
      [{ nextOrderId: 2 }, 'nextOrderId() == 2, expected 1'],
      [{ paused: false }, 'paused() != true'],
    ]
    for (const [over, problem] of cases) {
      const pre = await stateChecks((await chain(over)).r, AT, TX, 'pre-accept')
      expect(pre.problems, problem).to.deep.equal([problem])
      const v = await validateSafeTx((await chain(over)).r, file(), template(), AT, { deployTx: TX })
      expect(v, problem).to.deep.include({ ok: false, problems: [problem] })
      const post = await runSafeAcceptance((await chain({ ...ACCEPTED, ...over })).r, { approvedBytecodeHash: APPROVED, settlement: AT, deployTx: TX, phase: 'post-accept' })
      expect(post, problem).to.deep.include({ ok: false, problems: [problem] })
      expect(advice(post, true)).to.match(/^STOP/)
    }
  })

  it('the Safe file validation stops when the latest block goes back or a block changes hash during or after the checks', async () => {
    let heads = 0
    const back = await validateSafeTx((await chain({ blockNumber: () => (heads++ < 1 ? 150 : 149) })).r, file(), template(), AT, { deployTx: TX })
    expect(back).to.deep.include({ ok: false, problems: ['the node went back: its latest block 149 precedes the snapshot block 150'] })
    // A latest block that carries the snapshot's hash at another height stops the run: the snapshot is (150, A), and
    // the latest block then says (151, A), so the nonce re-read would not be a later state.
    let later = 0
    const twice = await validateSafeTx((await chain({ blockNumber: () => (later++ < 1 ? 150 : 151), blockHash: (n: number) => H(n === 151 ? 150 : n) })).r, file(), template(), AT, { deployTx: TX })
    expect(twice).to.deep.include({ ok: false, problems: [`block hash ${H(150)} names both block 150 and block 151`] })
    // Block 150 is read four times: the snapshot, the state checks' end, the latest block, and the final recheck.
    const at = (k: number) => {
      let reads = 0
      return (n: number) => (n === 150 && ++reads === k ? H(150150) : H(n))
    }
    expect(await validateSafeTx((await chain({ blockHash: at(3) })).r, file(), template(), AT, { deployTx: TX })).to.deep.include({
      ok: false,
      problems: [`block 150 changed hash during the checks (${H(150)} then ${H(150150)})`],
    })
    expect(await validateSafeTx((await chain({ blockHash: at(4) })).r, file(), template(), AT, { deployTx: TX })).to.deep.include({
      ok: false,
      problems: [`block 150 changed hash after the checks (${H(150)} then ${H(150150)})`],
    })
  })

  it('step 2 reads each value once at one block at or after the deployment, and a nomination whose check fails names its transaction', async () => {
    const c = await chain({ pendingOwner: zero })
    const ok = await postDeployReads(c.r, AT, EXPECTED.deployer, 100)
    expect(ok.problems).to.deep.equal([])
    expect(ok.reads).to.deep.include({ block: 150, blockHash: H(150), runtimeMatches: true, ROUTER: EXPECTED.router, WVC: EXPECTED.wvc, FACTORY: EXPECTED.factory, paused: true, DEPLOY_BLOCK: 100, nextOrderId: 1 })
    expect(c.seen.calls).to.equal(8) // ROUTER, WVC, FACTORY, then paused, owner, pendingOwner, DEPLOY_BLOCK, nextOrderId
    for (const b of c.seen.blocks) expect(b).to.deep.equal(PIN)
    const behind = await postDeployReads((await chain({ pendingOwner: zero })).r, AT, EXPECTED.deployer, 151)
    expect(behind.problems).to.deep.equal(['the node is behind: its latest block 150 precedes the deploy block 151'])
    const wrong: [Record<string, any>, string[]][] = [
      [{ pendingOwner: zero, DEPLOY_BLOCK: 99 }, ['DEPLOY_BLOCK() 99 != the deploy block 100']],
      [{ pendingOwner: zero, code: await runtime({ ...IMMUTABLES(), DEPLOY_BLOCK: 99 }) }, ["the runtime's DEPLOY_BLOCK immutable != the expected deploy block"]],
      [{}, ['pendingOwner() != 0']],
      [{ pendingOwner: zero, owner: EXPECTED.router }, ['owner() != deployer']],
      [{ pendingOwner: zero, paused: false, nextOrderId: 2 }, ['paused() != true', 'nextOrderId() != 1']],
      [{ pendingOwner: zero, code: '0x6000' }, ['runtime code differs from the artifact']],
    ]
    for (const [over, problems] of wrong) expect((await postDeployReads((await chain(over)).r, AT, EXPECTED.deployer, 100)).problems, JSON.stringify(over).slice(0, 200)).to.deep.equal(problems)
    // A problem found before a failed read goes with the failure.
    for (const [over, found] of [
      [{ pendingOwner: zero, ROUTER: EXPECTED.wvc, WVC: () => { throw timeout() } }, 'ROUTER()'],
      [{ pendingOwner: zero, paused: false, owner: () => { throw timeout() } }, 'paused() != true'],
    ] as [Record<string, any>, string][]) {
      const e = await postDeployReads((await chain(over)).r, AT, EXPECTED.deployer, 100).then(() => expect.fail(found), (x) => x)
      expect(e.code, found).to.equal('TIMEOUT')
      expect(e.message, found).to.equal(`timeout [problems found before this failure: ${found}]`)
    }

    // The nomination is sent; the check after it fails on a failed read: the error names the nomination's hash.
    const s = await deployStack()
    const failing = new StrictReader({ async request() { throw timeout() } })
    const e = await nominate(s.owner, s.settlement.address, failing).then(() => expect.fail('passed'), (x) => x)
    expect(e.code).to.equal('TIMEOUT')
    // The hash and block named are the nomination's own, read from the chain.
    const mined = await ethers.provider.getBlock('latest')
    expect(mined.transactions).to.have.length(1)
    const sentTx = await ethers.provider.getTransaction(mined.transactions[0])
    expect(sentTx.to).to.equal(s.settlement.address)
    expect(sentTx.data.slice(0, 10)).to.equal(SELECTORS.transferOwnership)
    expect(e.message).to.equal(`nominated in ${mined.transactions[0]} (block ${mined.number}), but the check after it failed: timeout. ${STEP3_CHECK}`)
    expect(await s.settlement.pendingOwner()).to.equal(EXPECTED.vinuSafe)
    // A pendingOwner() that is not VinuSafe after the nomination fails the check too.
    const mined150 = { sendTransaction: async () => ({ hash: H(6), nonce: 8, wait: async () => ({ transactionHash: H(6), blockNumber: 150 }) }) } as any
    expect(await nominate(mined150, AT, (await chain()).r)).to.deep.equal({ txHash: H(6), block: 150 })
    const wrongNominee = await nominate(mined150, AT, (await chain({ pendingOwner: EXPECTED.router })).r).then(() => expect.fail('passed'), (x) => x)
    expect(wrongNominee.message).to.equal(`nominated in ${H(6)} (block 150), but the check after it failed: pendingOwner(): ${EXPECTED.router} != expected ${EXPECTED.vinuSafe}. ${STEP3_CHECK}`)
  })

  it('step 1 stops on a wrong signer or a router wired to another WVC or factory', async () => {
    const ok = await preDeployComparison((await chain()).r, EXPECTED.deployer)
    expect(ok.constructorArgs).to.deep.equal([EXPECTED.router, EXPECTED.wvc, EXPECTED.factory, EXPECTED.deployer])
    expect(ok.bytecodeHash).to.equal(APPROVED)
    const wrong: [Record<string, any>, string, RegExp][] = [
      [{}, EXPECTED.router, /^deployer: 0x.* != expected 0x12BD0b15/],
      [{ WETH9: EXPECTED.factory }, EXPECTED.deployer, /^router\.WETH9\(\): /],
      [{ factory: EXPECTED.wvc }, EXPECTED.deployer, /^router\.factory\(\): /],
    ]
    for (const [over, deployer, re] of wrong) await preDeployComparison((await chain(over)).r, deployer).then(() => expect.fail(String(re)), (e) => expect(e.message).to.match(re))
  })

  it('every failure after a send names the transaction and the next step, so send mode is never rerun', async () => {
    const fail = <T>(p: Promise<T>) => p.then(() => expect.fail('passed'), (x) => x)
    // Step 2's receipt: the deployment is sent, its receipt request fails.
    const [real] = await ethers.getSigners()
    // The signer answers the send with a hash and no receipt, as a node that accepted the transaction would.
    const flaky = Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
      sendTransaction: async () => ({ hash: H(5), from: real.address, nonce: 0, wait: async () => { throw timeout() } }),
    })
    const reported: unknown[] = []
    const d = await fail(deploy(flaky, (x) => reported.push(x)))
    // The hash was reported as soon as the send returned, before waiting for the receipt failed.
    expect(reported).to.deep.equal([{ txHash: H(5), nonce: 0, address: utils.getContractAddress({ from: real.address, nonce: 0 }) }])
    expect(d.code).to.equal('TIMEOUT')
    expect(d.message).to.equal(`the deployment of ${utils.getContractAddress({ from: real.address, nonce: 0 })} was sent in ${H(5)}, but waiting for its receipt failed (TIMEOUT: timed out). ${STEP2_NEXT}`)
    // A failed read never means deploying again: a deployment that is on chain is continued from.
    expect(STEP2_NEXT).to.match(/^This run sent no nomination\. Do not start a new deployment yet: send mode without LO_RESUME_DEPLOY_TX deploys another contract\./)
    expect(STEP2_NEXT).to.contain(` Check the deployment on an explorer. ${UNDECIDED_SENT} If it succeeded, or a replacement with the same input did, run send mode with LO_RESUME_DEPLOY_TX set to the hash that was mined: it deploys nothing, checks that deployment and nominates VinuSafe. If the RPC keeps failing or stays behind, run that same send mode command with VINUSWAP_RPC_URL set to another RPC. If it reverted, or a different transaction replaced it, this run created no contract: restart from step 1. If the checks find any problem other than a node that is behind, an RPC that contradicts itself about this transaction included, check the deployment again on another RPC, which sends nothing: set LO_RESUME_DEPLOY_TX and LO_RPC_URL, and leave LO_DEPLOY_SEND unset. If that run finds the problem too, abandon the contract`)
    expect(STEP2_NEXT).to.contain("If the two disagree, or there is no other RPC, nominate nothing and abandon nothing until an explorer or #45's own node shows which is right. Then, if the problem is real, abandon the contract and restart from step 1; if it is not, run send mode with LO_RESUME_DEPLOY_TX, with VINUSWAP_RPC_URL set to the RPC that is right and LO_RPC_URL unset.")
    // It claims nothing about the deployment's state, which the problems report, and sends a used one to incident handling.
    expect(STEP2_NEXT).to.not.match(/paused and empty/)
    expect(STEP2_NEXT).to.match(/handle it as an incident first: the Deployer EOA pauses it and checks paused\(\) == true, and any order follows spec §9\.4 steps 2-3\. /)
    expect(STEP3_CHECK).to.contain(` Check this nomination on an explorer. ${UNDECIDED_SENT} If it succeeded, or a replacement with the same input did, continue with safe-acceptance.ts (step 4)`)
    expect(STEP3_CHECK).to.contain("If it reverted, or a different transaction that your team sent replaced it, run send mode with LO_RESUME_DEPLOY_TX set to the deployment's hash")
    // A dropped transaction has a way out (a self-transfer at its nonce), and both hash rows of README step 1 say the same.
    expect(UNDECIDED_SENT).to.match(/after 10 minutes, the Deployer EOA may settle it by sending a zero-value transfer to itself at that same nonce, which the run printed, with a gas price at least 10% higher \(nodes usually refuse a smaller increase as underpriced\): whichever of the two is mined decides, and a mined self-transfer counts as a different transaction that your team sent\.$/)
    const readme = fs.readFileSync(path.join(__dirname, '../../docs/limit-orders/handover/README.md'), 'utf8')
    expect(readme.split(UNDECIDED_SENT).length - 1, 'README step 1 hash rows').to.equal(2)
    expect(readme).to.not.contain('wait as above')
    expect(readme).to.contain(KEY_COMPROMISE)
    // Step 3's receipt: the nomination is sent, its receipt request fails.
    const sender = { sendTransaction: async () => ({ hash: H(6), nonce: 8, wait: async () => { throw timeout() } }) } as any
    const nominated: unknown[] = []
    const n = await fail(nominate(sender, AT, (await chain()).r, (x) => nominated.push(x)))
    expect(nominated).to.deep.equal([{ txHash: H(6), nonce: 8 }])
    expect(n.message).to.equal(`the nomination of ${EXPECTED.vinuSafe} was sent in ${H(6)}, but waiting for its receipt failed (TIMEOUT: timed out). ${STEP3_CHECK}`)
    // The send itself fails. ethers broadcasts, then looks the transaction up: a failed lookup carries the hash in
    // transactionHash, and a lost broadcast reply carries none. Each names what to do next; a node message, which can
    // carry the RPC URL, is never shown.
    const leaky = (extra: object) => Object.assign(new Error('could not reach https://user:s3cret@rpc.example/KEY123?key=AAbb+CCdd'), { code: 'SERVER_ERROR' }, extra)
    const deploySend = (extra: object) => Object.assign(Object.create(Object.getPrototypeOf(real)), real, { sendTransaction: async () => { throw leaky(extra) } })
    const withHash = await fail(deploy(deploySend({ transactionHash: H(8) })))
    expect(withHash.message).to.equal(`the deployment was sent in ${H(8)}, but the send did not complete (SERVER_ERROR: message not shown). ${STEP2_NEXT}`)
    const noHash = await fail(deploy(deploySend({})))
    expect(noHash.message).to.equal(`the deployment failed (SERVER_ERROR: message not shown). ${MAYBE_SENT} If it was broadcast: ${STEP2_NEXT} ${STEP2_NOT_SENT}`)
    expect(STEP2_NOT_SENT).to.equal('If it was not broadcast, nothing is on chain: restart from step 1.')
    // A sent nomination that is still pending is undecided: wait, never abandon or continue on it yet.
    expect(UNDECIDED_SENT).to.match(/^If it is still pending or not yet visible, it is undecided: wait until it is mined, or until another transaction from the Deployer EOA uses its nonce \(a replacement\)\./)
    expect(STEP3_CHECK).to.contain(UNDECIDED_SENT)
    const nominateSend = (extra: object) => ({ sendTransaction: async () => { throw leaky(extra) } }) as any
    const nHash = await fail(nominate(nominateSend({ transactionHash: H(9) }), AT, (await chain()).r))
    expect(nHash.message).to.equal(`the nomination of ${EXPECTED.vinuSafe} was sent in ${H(9)}, but the send did not complete (SERVER_ERROR: message not shown). ${STEP3_CHECK}`)
    const nNoHash = await fail(nominate(nominateSend({}), AT, (await chain()).r))
    expect(nNoHash.message).to.equal(`the nomination of ${EXPECTED.vinuSafe} failed (SERVER_ERROR: message not shown). ${MAYBE_SENT} If it was broadcast: ${STEP3_CHECK} ${step3NotSent(AT)}`)
    // Not broadcast, the nomination leaves a live deployment: it is named, and nominated without deploying again.
    expect(step3NotSent(AT)).to.match(new RegExp(`^If it was not broadcast, the deployment at ${AT} is live, not nominated and still owned by the Deployer EOA: run send mode with LO_RESUME_DEPLOY_TX set to the deployment's hash, which deploys nothing`))
    for (const x of [withHash, noHash, nHash, nNoHash]) {
      expect(x.message).to.not.match(/s3cret|KEY123|AAbb|rpc\.example/i)
      expect(x.cause).to.equal(undefined)
    }
    expect(await sendStep(async () => 'sent', 'x', 'next', 'not sent')).to.equal('sent')
    // The send can hang with no hash (ethers polls for the transaction with no time limit): deploy.ts says before each
    // send what to do then.
    expect(HANG_BEFORE_HASH).to.equal("If this hangs or is interrupted before a hash is printed, it may have been broadcast: do not run send mode again; check the Deployer EOA's latest nonce and transactions on an explorer first (README step 1).")
    // The signer's own calls (its address, its chain id) are made safe the same way, and the CLIs print an error as its
    // message and code only.
    const sc = await fail(signerCall("the signer's chain id", async () => { throw leaky({}) }))
    expect(sc.message).to.equal("the signer's chain id failed (SERVER_ERROR: message not shown)")
    expect(sc.code).to.equal('SERVER_ERROR')
    expect(sc.cause).to.equal(undefined)
    expect(await signerCall('x', async () => 7)).to.equal(7)
    expect(errorText(sc)).to.equal("the signer's chain id failed (SERVER_ERROR: message not shown) (code SERVER_ERROR)")
    expect(errorText(new Error('plain'))).to.equal('plain')
    expect(errorText(Object.assign(new Error('x'), { code: 'https://k3y@rpc' }))).to.equal('x')
    expect(await waitSent({ hash: H(7), wait: async () => 'receipt' }, 'sent', 'next')).to.equal('receipt')
    // A revert and a replacement are named as what they are. ethers calls one with the same input 'repriced': for a
    // deployment it did create the contract.
    const replaced = (reason: string, status = 1, hash: unknown = H(8)) => ({ code: 'TRANSACTION_REPLACED', reason, replacement: { hash }, receipt: { status } })
    const waits: [object, string][] = [
      [{ code: 'CALL_EXCEPTION', receipt: { status: 0 } }, 'it was mined and reverted'],
      [{ code: 'CALL_EXCEPTION' }, 'waiting for its receipt failed (CALL_EXCEPTION: message not shown)'],
      [replaced('repriced'), `it was replaced by a transaction with the same input, ${H(8)}`],
      [replaced('repriced', 0), `it was replaced by a transaction with the same input, ${H(8)}, which reverted`],
      [replaced('cancelled'), `it was replaced by a different transaction, ${H(8)}`],
      [replaced('replaced'), `it was replaced by a different transaction, ${H(8)}`],
      [replaced('repriced', 1, 'https://k3y@rpc'), 'waiting for its receipt failed (TRANSACTION_REPLACED: message not shown)'],
    ]
    for (const [error, why] of waits) {
      const e = await fail(waitSent({ hash: H(7), wait: async () => { throw Object.assign(new Error('x'), error) } }, 'the deployment was sent', 'NEXT'))
      expect(e.message).to.equal(`the deployment was sent in ${H(7)}, but ${why}. NEXT`)
    }
    // Step 2's checks: a failed read, and a problem, both name the deployment; the reads are shown first.
    const dep = { address: AT, txHash: TX, block: 100 }
    const shown: unknown[] = []
    const read = await fail(checkDeployment((await chain({ pendingOwner: zero, paused: false, owner: () => { throw timeout() } })).r, dep, EXPECTED.deployer, (x) => shown.push(x)))
    expect(read.code).to.equal('TIMEOUT')
    expect(read.message).to.equal(`step 2 reads failed after deploying ${AT} in ${TX}: timeout [problems found before this failure: paused() != true]. ${STEP2_NEXT}`)
    expect(shown).to.deep.equal([])
    const bad = await fail(checkDeployment((await chain({ pendingOwner: EXPECTED.router })).r, dep, EXPECTED.deployer, (x) => shown.push(x)))
    expect(bad.message).to.equal(`step 2 checks failed for ${AT} (${TX}): pendingOwner() != 0. ${STEP2_NEXT}`)
    expect(shown).to.have.length(1)
    const ok = await checkDeployment((await chain({ pendingOwner: zero })).r, dep, EXPECTED.deployer, (x) => shown.push(x))
    expect(ok.problems).to.deep.equal([])
    expect(shown[1]).to.deep.equal(ok.reads)
  })

  it('deploy.ts send mode refuses LO_RPC_URL, any chain but 207 on the reader or the signer, and an unapproved bytecode hash', () => {
    const hash = utils.hexZeroPad('0xc0de', 32)
    const ok = { chainId: 207, signerChainId: 207, approved: hash, bytecodeHash: hash }
    expect(refuseSend(ok)).to.equal(undefined)
    expect(refuseSend({})).to.equal(undefined)
    expect(refuseSend({ ...ok, rpcUrl: 'http://second.example' })).to.match(/^LO_RPC_URL is set/)
    expect(refuseSend({ rpcUrl: '' })).to.match(/^LO_RPC_URL is set/)
    expect(refuseSend({ ...ok, chainId: 31337 })).to.equal('chain 31337 is not 207')
    expect(refuseSend({ ...ok, signerChainId: 1 })).to.equal("the signer's chain 1 is not 207")
    expect(refuseSend({ ...ok, approved: undefined })).to.match(/^creation bytecode hash 0x0+c0de != LO_APPROVED_BYTECODE_HASH \(unset\): take the approved hash from the audit's report \(#28\), never from this output$/)
    expect(refuseSend({ ...ok, approved: '' })).to.match(/\(unset\): /)
    expect(refuseSend({ ...ok, approved: utils.hexZeroPad('0x01', 32) })).to.match(/^creation bytecode hash /)
    expect(refuseSend({ ...ok, nonces: { latest: 7, pending: 7 } })).to.equal(undefined)
    expect(refuseSend({ ...ok, nonces: { latest: 7, pending: 8 } })).to.match(/^the Deployer EOA has a transaction that is not mined \(next nonce 7, 8 with pending ones\)\. Look it up on an explorer first\. If it is a deployment or a nomination, follow the row for its hash in README step 1's table\. Otherwise wait until it is mined, then run again; a new deployment needs a new dry run$/)
    expect(refuseSend({ ...ok, nonces: { latest: 7, pending: 7 }, deployNonce: '7' })).to.equal(undefined)
    for (const other of ['', '6', '8', '07', '0x7', ' 7']) expect(refuseSend({ ...ok, nonces: { latest: 7, pending: 7 }, deployNonce: other }), other).to.match(/^LO_DEPLOY_NONCE .* is not the Deployer EOA's next nonce 7\. If an earlier run may have sent a deployment, look it up/)
  })

  // deploy.ts's whole behaviour against the scripted node, with a signer that records what it is asked to send. The
  // node shows VinuSafe nominated once a nomination was sent, and counts what was sent: from nonce 7 on, or from 8 when the
  // deployment at nonce 7 is already there.
  async function script(env: Record<string, string>, over: Record<string, any> = {}, sig: { none?: boolean; fails?: boolean; address?: string; chainId?: number } = {}) {
    const [real] = await ethers.getSigners()
    const sent: { to?: string; data: string; nonce?: number; before: string }[] = []
    const lines: string[] = []
    const signer = Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
      getAddress: async () => sig.address ?? EXPECTED.deployer,
      getChainId: async () => sig.chainId ?? 207,
      sendTransaction: async (t: any) => {
        sent.push({ to: t.to, data: utils.hexlify(t.data), nonce: t.nonce, before: lines[lines.length - 1] })
        const [hash, blockNumber] = t.to ? [H(9), 150] : [TX, 100]
        return { hash, nonce: t.nonce, from: EXPECTED.deployer, wait: async () => ({ transactionHash: hash, blockNumber, logs: [] }) }
      },
    })
    const c = await chain({ pendingOwner: () => (sent.some((x) => x.to) ? EXPECTED.vinuSafe : zero), txCount: () => (env.LO_RESUME_DEPLOY_TX === undefined ? 7 : 8) + sent.length, ...over })
    let readers = 0
    let loads = 0
    const error: Error | undefined = await runDeploy({
      env, networkName: 'vinu', source: () => 'network vinu', log: (line) => lines.push(line),
      signer: async () => {
        loads++
        if (sig.fails) throw new Error('could not detect network')
        return sig.none ? undefined : signer
      },
      reader: () => { readers++; return c.r },
    }).then(() => undefined, (e) => e)
    return { sent, lines, readers, loads, error: error?.message, requests: c.seen.requests }
  }
  const SEND = () => ({ LO_DEPLOY_SEND: '1', LO_DEPLOY_NONCE: '7', LO_APPROVED_BYTECODE_HASH: APPROVED })
  // As the runbook says, added to the command that deployed: its LO_DEPLOY_NONCE is still set, and not used.
  const RESUME = () => ({ LO_DEPLOY_SEND: '1', LO_DEPLOY_NONCE: '7', LO_RESUME_DEPLOY_TX: TX, LO_APPROVED_BYTECODE_HASH: APPROVED })

  it('deploy.ts sends nothing when any gate refuses, and a dry run needs no key', async () => {
    const refused: [string, Record<string, string>, Record<string, any>, object, RegExp][] = [
      ['LO_RPC_URL', { ...SEND(), LO_RPC_URL: 'http://second.example' }, {}, {}, /^refusing to send: LO_RPC_URL is set/],
      ['the reader\'s chain', SEND(), { chainId: 1 }, {}, /^refusing to send: chain 1 is not 207$/],
      ['the signer\'s chain', SEND(), {}, { chainId: 1 }, /^refusing to send: the signer's chain 1 is not 207$/],
      ['no nonce', { LO_DEPLOY_SEND: '1', LO_APPROVED_BYTECODE_HASH: APPROVED }, {}, {}, /^refusing to send: LO_DEPLOY_NONCE \(unset\) is not the Deployer EOA's next nonce 7\./],
      ['the same command once more, after it deployed', SEND(), { txCount: 8 }, {}, /^refusing to send: LO_DEPLOY_NONCE 7 is not the Deployer EOA's next nonce 8\./],
      ['no approved hash', { LO_DEPLOY_SEND: '1' }, {}, {}, /^refusing to send: creation bytecode hash .* \(unset\)/],
      ['another approved hash', { ...SEND(), LO_APPROVED_BYTECODE_HASH: H(1) }, {}, {}, /^refusing to send: creation bytecode hash /],
      ['a pending transaction', SEND(), { txCount: (tag: string) => (tag === 'pending' ? 8 : 7) }, {}, /^refusing to send: the Deployer EOA has a transaction that is not mined/],
      ['another signer', SEND(), {}, { address: EXPECTED.router }, /^deployer: /],
      ['no signer', SEND(), {}, { none: true }, /^no signer configured/],
      ['a miswired router', SEND(), { WETH9: EXPECTED.factory }, {}, /^router\.WETH9\(\)/],
      ['a check without the approved hash', { LO_RESUME_DEPLOY_TX: TX }, {}, {}, /^refusing to check: creation bytecode hash .* \(unset\)/],
      ['a check on another chain', { LO_RESUME_DEPLOY_TX: TX, LO_APPROVED_BYTECODE_HASH: APPROVED }, { chainId: 1 }, {}, /^refusing to check: chain 1 is not 207$/],
      ['an empty resume hash', { ...SEND(), LO_RESUME_DEPLOY_TX: '' }, {}, {}, /^set LO_RESUME_DEPLOY_TX to the hash/],
    ]
    for (const [label, env, over, sig, re] of refused) {
      const r = await script(env, over, sig)
      expect(r.error, label).to.match(re)
      expect(r.sent, label).to.deep.equal([])
    }
    // LO_RPC_URL is refused before a reader exists.
    expect((await script({ ...SEND(), LO_RPC_URL: '' })).readers).to.equal(0)
    for (const none of [true, false]) {
      const dry = await script({}, { txCount: (tag: string) => (tag === 'pending' ? 9 : 7) }, { none })
      expect(dry.error).to.equal(undefined)
      expect(dry.sent).to.deep.equal([])
      expect(dry.lines[0]).to.equal(`network vinu, chainId 207, deployer ${EXPECTED.deployer}${none ? ' (no signer configured: the expected Deployer EOA)' : ''}, reading from network vinu`)
      expect(JSON.parse(dry.lines[2])).to.deep.include({ bytecodeHash: APPROVED, deployerNonce: { latest: 7, pending: 9 } })
      expect(dry.lines[3]).to.match(/^dry run: nothing sent\. .*use the report's value as LO_APPROVED_BYTECODE_HASH/)
    }
    // On a second RPC it loads no signer, which would ask the network's own RPC. Every other run needs that signer.
    const second = await script({ LO_RPC_URL: 'http://second.example' }, {}, { fails: true })
    expect([second.error, second.loads, second.sent.length]).to.deep.equal([undefined, 0, 0])
    expect(second.lines[0]).to.contain(`deployer ${EXPECTED.deployer} (no signer loaded: the expected Deployer EOA)`)
    for (const env of [{}, SEND(), RESUME()]) expect((await script(env, {}, { fails: true })).error).to.match(/^loading the signer failed/)
  })

  it('deploy.ts deploys and nominates once, naming each nonce and hash, and continues from a deployment without deploying again', async () => {
    const address = utils.getContractAddress({ from: EXPECTED.deployer, nonce: 7 })
    const full = await script(SEND())
    expect(full.error).to.equal(undefined)
    expect(full.sent.map((x) => x.to)).to.deep.equal([undefined, address])
    expect(full.sent[0].data).to.equal(await creationData())
    expect(full.sent[0].before).to.equal(`step 2: sending the deployment, nonce 7. ${HANG_BEFORE_HASH}`)
    expect(full.sent.map((x) => x.nonce)).to.deep.equal([7, 8]) // each send is pinned to the nonce it printed
    expect(full.sent[1].data).to.equal(lo.encodeFunctionData('transferOwnership', [EXPECTED.vinuSafe]))
    expect(full.sent[1].before).to.equal(`step 3: sending the nomination of ${EXPECTED.vinuSafe} to ${address}, nonce 8. ${HANG_BEFORE_HASH}`)
    expect(full.lines).to.include(`step 2: sent the deployment of ${address} in ${TX} (nonce 7); record this hash and nonce now`)
    expect(full.lines).to.include(`step 3: sent the nomination in ${H(9)} (nonce 8); record this hash and nonce now`)
    expect(full.lines[full.lines.length - 1]).to.contain(`LO_SETTLEMENT=${address} LO_DEPLOY_TX=${TX} `)

    // One failed read after the deployment: nothing is nominated, and the message says how to continue.
    const fail = () => { throw timeout() }
    let counts = 0
    for (const over of [{ owner: fail }, { txCount: () => (counts++ < 2 ? 7 : fail()) }]) {
      const cut = await script(SEND(), over)
      expect(cut.sent.map((x) => x.to)).to.deep.equal([undefined])
      expect(cut.error).to.contain(`${address}`)
      expect(cut.error).to.contain(TX)
      expect(cut.error!.endsWith(STEP2_NEXT), cut.error).to.equal(true)
    }
    // A transaction still pending before the nomination stops it too.
    let reads = 0
    const busy = await script(SEND(), { txCount: (tag: string) => (tag === 'pending' && ++reads > 1 ? 9 : 7) })
    expect(busy.sent).to.have.length(1)
    expect(busy.error).to.match(/ was not sent: refusing to send: the Deployer EOA has a transaction that is not mined/)

    // A node that still counts from before the deployment stops it: the nonce it gives is the deployment's own.
    const lagging = await script(SEND(), { txCount: 7 })
    expect(lagging.sent).to.have.length(1)
    expect(lagging.error).to.contain('the node is behind: it gives next nonce 7, and the deployment used 7')
    expect(lagging.error!.endsWith(STEP2_NEXT)).to.equal(true)

    // Continuing sends the nomination only, to the contract the deployment's receipt names.
    const resumed = await script(RESUME())
    expect(resumed.error).to.equal(undefined)
    expect(resumed.sent.map((x) => [x.to, x.nonce])).to.deep.equal([[AT, 8]])
    // Without the deployment's nonce in the environment too.
    const { LO_DEPLOY_NONCE: _unused, ...bare } = RESUME()
    expect((await script(bare)).sent.map((x) => x.to)).to.deep.equal([AT])
    // A node that still counts from before the deployment stops this route as well.
    const behind = await script(RESUME(), { txCount: 7 })
    expect(behind.sent).to.deep.equal([])
    expect(behind.error).to.contain('the node is behind: it gives next nonce 7, and the deployment used 7')
    // Without LO_DEPLOY_SEND it only checks the deployment: nothing is sent, and no signer is loaded: neither the network's own
    // RPC nor the configured key matters. On a second RPC or not.
    const check = { LO_RESUME_DEPLOY_TX: TX, LO_APPROVED_BYTECODE_HASH: APPROVED, LO_RPC_URL: 'http://second.example' }
    const { LO_RPC_URL: _second, ...own } = check
    for (const [env, sig] of [[check, { fails: true }], [own, { fails: true }], [check, { address: EXPECTED.router }]] as const) {
      const checked = await script(env, {}, sig)
      expect(checked.error).to.equal(undefined)
      expect(checked.loads).to.equal(0)
      expect(checked.sent).to.deep.equal([])
      expect(checked.lines[checked.lines.length - 1]).to.equal(`check only: ${AT}, deployed in ${TX} (block 100), passes step 2 on this RPC. Nothing was sent, and VinuSafe is not nominated yet. If another RPC found a problem, the two disagree: nominate nothing until an explorer or #45's own node shows which is right, then follow the row for a deployment hash in README step 1's table.`)
      const failing = await script(env, { code: '0x6000' }, sig)
      expect(failing.sent).to.deep.equal([])
      expect(failing.error).to.match(/^step 2 checks failed for .*: runtime code differs from the artifact\. This run sent no nomination\./)
    }
    expect(resumed.lines).to.include(`step 2: continuing from ${AT}, deployed in ${TX} (block 100); nothing is deployed`)

    // It sends nothing unless that transaction is the audited, successful creation and the contract is as deployed.
    const receipt = { transactionHash: TX, contractAddress: AT, status: '0x1', blockNumber: '0x64', blockHash: H(100) }
    const next = "Check on an explorer that this hash is the deployment's, then follow the row for a deployment hash in README step 1's table\\.$"
    const stops: [Record<string, any>, RegExp][] = [
      [{ receipt: null }, new RegExp(`has no receipt: it is not mined, or the node is behind\\. Nothing was sent\\. ${next}`)],
      [{ receipt: { ...receipt, contractAddress: null } }, new RegExp(`created no contract\\. Nothing was sent\\. ${next}`)],
      [{ receipt: { ...receipt, status: '0x0' } }, new RegExp(`is not a deployment to continue from: deploy transaction reverted\\. Nothing was sent\\. ${next}`)],
      [{ tx: { hash: TX, from: EXPECTED.router, to: null, input: await creationData(), blockNumber: '0x64', blockHash: H(100) } }, /is not a deployment to continue from: deploy transaction sent by /],
      [{ receipt: fail }, new RegExp(`^reading the deployment 0x0+7 failed: timeout\\. Nothing was sent: run the same command again\\. If it fails again: ${next}`)],
      [{ tx: fail }, new RegExp(`^reading the deployment 0x0+7 failed: timeout\\. Nothing was sent: run the same command again\\. If it fails again: ${next}`)],
      [{ paused: false, nextOrderId: 2 }, /^step 2 checks failed for .*: paused\(\) != true; nextOrderId\(\) != 1\. /],
      [{ pendingOwner: EXPECTED.vinuSafe }, /already has VinuSafe nominated\. Nothing more to send: continue with safe-acceptance\.ts \(step 4\)\.$/],
      // After the acceptance, before or after step 5: the contract is live, and never one to abandon.
      [ACCEPTED, /^VinuSafe already owns .*: the acceptance has executed\. Nothing was sent\. If step 5 has not run yet, run safe-acceptance\.ts with LO_PHASE=post-accept, .*after step 5 the handover is complete\.$/],
      [{ ...ACCEPTED, paused: false, nextOrderId: 4 }, /^VinuSafe already owns .*the handover is complete\.$/],
      [{ pendingOwner: EXPECTED.router }, /^step 2 checks failed for .*: pendingOwner\(\) != 0\. /],
      [{ pendingOwner: EXPECTED.vinuSafe, paused: false }, /^step 2 checks failed for .*: paused\(\) != true; pendingOwner\(\) != 0\. /],
    ]
    for (const [over, re] of stops) {
      const r = await script(RESUME(), over)
      expect(r.error, String(re)).to.match(re)
      expect(r.sent, String(re)).to.deep.equal([])
      // The check-only run finds the same.
      expect((await script({ ...check, LO_DEPLOY_NONCE: '7' }, over)).error, String(re)).to.equal(r.error)
    }
    await resumeDeployment((await chain()).r, '0x12').then(() => expect.fail('passed'), (e) => expect(e.message).to.match(/^set LO_RESUME_DEPLOY_TX/))
  })

  it('LO_RPC_URL names a second RPC: shown as read, never on the network\'s own host, never used to generate a file', async () => {
    const net = { name: 'vinu', config: { url: 'https://rpc.example/v1/KEY' } }
    expect(rpcSource({}, net)).to.deep.equal({ url: 'https://rpc.example/v1/KEY', source: 'network vinu', second: false })
    expect(rpcSource({}, { name: 'hardhat', config: {} })).to.deep.equal({ url: undefined, source: 'network hardhat', second: false })
    expect(rpcSource({ LO_RPC_URL: 'https://other.example/KEY2' }, net)).to.deep.equal({ url: 'https://other.example/KEY2', source: 'LO_RPC_URL (another host)', second: true })
    expect(rpcSource({ LO_RPC_URL: 'http://127.0.0.1:8546' }, { name: 'vinu', config: { url: 'http://127.0.0.1:8545' } }).second).to.equal(true)
    expect(() => rpcSource({ LO_RPC_URL: '' }, net)).to.throw(/^LO_RPC_URL is set but empty/)
    expect(() => networkReader({ LO_RPC_URL: '' })).to.throw(/^LO_RPC_URL is set but empty/)
    for (const same of ['https://rpc.example/v1/KEY', 'https://RPC.example:443/other', 'http://rpc.example/']) {
      expect(() => rpcSource({ LO_RPC_URL: same }, net), same).to.throw(/^LO_RPC_URL is on the same host as the network's own RPC/)
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-second-'))
    try {
      const good = path.join(tmp, 'good.json')
      fs.writeFileSync(good, JSON.stringify(file()))
      const base = { LO_APPROVED_BYTECODE_HASH: APPROVED, LO_SETTLEMENT: AT, LO_DEPLOY_TX: TX }
      const run = async (env: Record<string, string>, second = false, over: Record<string, any> = {}) => {
        const out: string[] = []
        const err: string[] = []
        const c = await chain(over)
        const code = await cli({ ...base, ...env }, { reader: () => c.r, source: () => ({ source: second ? 'SECOND' : 'FIRST', second }), out: (x) => out.push(x), err: (x) => err.push(x) })
        return { code, out: out.join('\n'), err: err.join('\n'), requests: c.seen.requests }
      }
      const gen = await run({ LO_SAFE_TX_OUT: path.join(tmp, 'second.json') }, true)
      expect([gen.code, gen.requests]).to.deep.equal([1, 0])
      expect(gen.err).to.match(/^LO_RPC_URL is set without LO_SAFE_TX: a second RPC only repeats the validation of the same file/)
      expect(fs.existsSync(path.join(tmp, 'second.json'))).to.equal(false)
      const val = await run({ LO_SAFE_TX: good }, true)
      expect([val.code, val.err]).to.deep.equal([0, ''])
      expect(JSON.parse(val.out)).to.deep.include({ rpc: 'SECOND', ok: true, mode: 'validated' })
      const post = await run({ LO_PHASE: 'post-accept' }, true, ACCEPTED)
      expect(post.code).to.equal(0)
      expect(JSON.parse(post.out)).to.deep.include({ rpc: 'SECOND', ok: true, mode: 'post-accept' })
      const first = await run({ LO_SAFE_TX_OUT: path.join(tmp, 'first.json') })
      expect(first.code).to.equal(0)
      expect(JSON.parse(first.out)).to.deep.include({ rpc: 'FIRST', ok: true, mode: 'generated', safeTxHash: SAFE_HASH })
      // The command line runs against chain 207 only, and knows only its two phases.
      const other = await run({ LO_SAFE_TX: good }, false, { chainId: 1 })
      expect([other.code, other.out, other.requests]).to.deep.equal([1, '', 1])
      expect(other.err).to.match(/^connected to chain 1; this script runs against chain 207 only\nSTOP: the check did not complete\. Do not sign or execute /)
      for (const phase of ['', 'post', 'POST-ACCEPT']) {
        const bad = await run({ LO_PHASE: phase, LO_SAFE_TX: good })
        expect([bad.code, bad.requests], phase).to.deep.equal([1, 0])
        expect(bad.err, phase).to.match(new RegExp(`^LO_PHASE=${phase}: set pre-accept \\(the default\\) or post-accept\\n`))
      }
      // A failed check exits 1, names the file not to sign, and prints no transaction or hash to approve.
      const stop = await run({ LO_SAFE_TX: good }, false, { paused: false })
      expect(stop.code).to.equal(1)
      expect(stop.err).to.contain(`Do not sign or execute ${good}.`)
      expect(stop.out).to.not.contain(SAFE_HASH)
      expect(JSON.parse(stop.out)).to.not.have.any.keys('tx', 'safeTxHash')
      const postStop = await run({ LO_PHASE: 'post-accept' })
      expect(postStop.code).to.equal(1)
      expect(postStop.err).to.match(/^STOP: a post-acceptance check failed\. Do not publish/)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('the hash the owners approve is computed from the file, not taken from the RPC', async () => {
    expect(localSafeTxHash(file())).to.equal(SAFE_HASH) // the live VinuSafe's own answer for these fields
    // An RPC that answers with another transaction's hash cannot get it into a file, and stops the run.
    const lie = { safeTxHash: H(0xbad) }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-hash-'))
    try {
      const out = path.join(tmp, 'f.json')
      const gen = await runSafeAcceptance((await chain(lie)).r, { approvedBytecodeHash: APPROVED, settlement: AT, deployTx: TX, out })
      expect(gen).to.deep.include({ ok: false, problems: ["VinuSafe.getTransactionHash() is not the hash computed from the file's fields: do not trust this RPC"] })
      expect(JSON.stringify(gen)).to.not.contain(H(0xbad).slice(2))
      expect(fs.existsSync(out)).to.equal(false)
      // A file that carries the lying node's hash is refused before any request.
      const c = await chain(lie)
      const v = await validateSafeTx(c.r, { ...file(), safeTxHash: H(0xbad) }, template(), AT, { deployTx: TX })
      expect(v).to.deep.include({ ok: false, problems: ["safeTxHash is not the hash of the file's fields"] })
      expect(c.seen.requests).to.equal(0)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('the CLI checks its inputs and the Safe file before its first RPC request, then the chain id', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-entry-'))
    try {
      const badFile = path.join(tmp, 'bad.json')
      fs.writeFileSync(badFile, JSON.stringify({ ...file(), operation: 1 }))
      const goodFile = path.join(tmp, 'good.json')
      fs.writeFileSync(goodFile, JSON.stringify(file()))
      let requests = 0
      const counting: Transport = { async request() { requests++; throw new Error('no request may be made') } }
      const r = new StrictReader(counting)
      const refused: [Record<string, any>, RegExp][] = [
        [{ settlement: '0x1234', deployTx: TX }, /set LO_SETTLEMENT/],
        [{ settlement: AT, deployTx: '0x12' }, /set LO_DEPLOY_TX/],
        [{ settlement: AT, deployTx: TX, safeTx: '' }, /LO_SAFE_TX is set but empty/],
        [{ settlement: AT, deployTx: TX, out: '' }, /LO_SAFE_TX_OUT is set but empty/],
        [{ settlement: AT, deployTx: TX, safeTx: path.join(tmp, 'missing.json') }, /ENOENT/],
      ]
      for (const [opts, re] of refused) {
        await runSafeAcceptance(r, { approvedBytecodeHash: APPROVED, ...opts, requireChainId: 207 } as any).then(() => expect.fail(JSON.stringify(opts)), (e) => expect(e.message).to.match(re))
      }
      const schema = await runSafeAcceptance(r, { approvedBytecodeHash: APPROVED, settlement: AT, deployTx: TX, safeTx: badFile, requireChainId: 207 })
      expect(schema).to.deep.include({ ok: false, mode: 'validated', problems: ['operation 1 != 0 (CALL)'] })
      expect(requests).to.equal(0)
      // Then the chain id, before anything else is read.
      const other = await chain({ chainId: 1 })
      await runSafeAcceptance(other.r, { approvedBytecodeHash: APPROVED, settlement: AT, deployTx: TX, safeTx: goodFile, requireChainId: 207 }).then(
        () => expect.fail('ran on chain 1'),
        (e) => expect(e.message).to.equal('connected to chain 1; this script runs against chain 207 only')
      )
      expect(other.seen.requests).to.equal(1)
      const right = await runSafeAcceptance((await chain()).r, { approvedBytecodeHash: APPROVED, settlement: AT, deployTx: TX, safeTx: goodFile, requireChainId: 207 })
      expect(right).to.deep.include({ ok: true, mode: 'validated' })
      // The approved creation bytecode hash (#28): a checkout whose compiled hash differs is refused before any request,
      // in every phase, and the hash every check compared with is printed.
      const { bytecodeHash } = await artifactInfo()
      expect(right.bytecodeHash).to.equal(bytecodeHash)
      for (const phase of ['pre-accept', 'post-accept'] as const) {
        // Unset or empty: refused, so no caller can skip the comparison.
        for (const approved of [undefined, '']) {
          await runSafeAcceptance(r, { settlement: AT, deployTx: TX, safeTx: goodFile, requireChainId: 207, phase, approvedBytecodeHash: approved as unknown as string }).then(
            () => expect.fail(`${phase} ran with ${JSON.stringify(approved)}`),
            (e) => expect(e.message).to.equal("set LO_APPROVED_BYTECODE_HASH to the creation bytecode hash in the audit's report (#28), as deploy.ts requires")
          )
        }
        const other = utils.hexZeroPad('0x01', 32)
        await runSafeAcceptance(r, { settlement: AT, deployTx: TX, safeTx: goodFile, requireChainId: 207, phase, approvedBytecodeHash: other }).then(
          () => expect.fail(`${phase} ran with another hash`),
          (e) => expect(e.message).to.equal(`this checkout's creation bytecode hash ${bytecodeHash} != LO_APPROVED_BYTECODE_HASH ${other}: check out and compile the audited commit`)
        )
      }
      expect(requests).to.equal(0)
      const approved = await runSafeAcceptance((await chain()).r, { settlement: AT, deployTx: TX, safeTx: goodFile, requireChainId: 207, approvedBytecodeHash: bytecodeHash.toUpperCase().replace('0X', '0x') })
      expect(approved).to.deep.include({ ok: true, mode: 'validated', bytecodeHash })
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('the Safe file validation passes only when the file, the nonce, the simulation and the state agree, all at one block', async () => {
    const clean = await chain()
    const ok = await validateSafeTx(clean.r, file(), template(), AT, { deployTx: TX })
    expect(ok).to.deep.include({ ok: true, problems: [], callOk: true, safeNonce: '5' })
    expect(ok.state).to.deep.include({ block: 150, blockHash: H(150) })
    for (const b of clean.seen.blocks.slice(0, -1)) expect(b).to.deep.equal(PIN) // the last read is the nonce re-read at the latest block
    const reverting = () => { throw new ProviderError('execution reverted', -32000) }
    const cases: [Record<string, any>, RegExp[]][] = [
      [{ acceptance: reverting }, [/^eth_call of acceptOwnership\(\) from VinuSafe failed \(-32000\)/]],
      [{ acceptance: '0x01' }, [/returned data \(1 bytes\), expected none$/]],
      [{ pendingOwner: zero, acceptance: reverting }, [/failed \(-32000\)/, /^pendingOwner\(\) != VinuSafe$/]],
      [{ ...ACCEPTED, acceptance: reverting }, [/failed \(-32000\)/, /^owner\(\) != Deployer EOA$/, /^pendingOwner\(\) != VinuSafe$/]],
      [{ receipt: { transactionHash: TX, contractAddress: EXPECTED.router, status: '0x1', blockNumber: '0x64', blockHash: H(100) } }, [/^deploy transaction created /]],
      [{ code: '0x6000', acceptance: reverting }, [/failed \(-32000\)/, /^runtime code differs/]],
      [{ nonce: 6 }, [/^nonce 5 != VinuSafe\.nonce\(\) 6: regenerate the file$/]],
      [{ safeTxHash: utils.hexZeroPad('0x01', 32) }, [/^VinuSafe\.getTransactionHash\(\) is not the hash computed from the file's fields: do not trust this RPC$/]],
    ]
    for (const [over, res] of cases) {
      const r = await validateSafeTx((await chain(over)).r, file(), template(), AT, { deployTx: TX })
      expect(r.ok, JSON.stringify(over)).to.equal(false)
      expect(r.problems, JSON.stringify(over)).to.have.length(res.length)
      res.forEach((re, i) => expect(r.problems[i], JSON.stringify(over)).to.match(re))
      expect(advice(r, false)).to.match(/^STOP/)
    }
    // A generated file is validated at the snapshot it was built at: a latest block that then goes back stops it.
    let genHeads = 0
    const tmpGen = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-gen-'))
    try {
      const gen = await runSafeAcceptance((await chain({ blockNumber: () => (genHeads++ < 1 ? 151 : 150) })).r, { approvedBytecodeHash: APPROVED, settlement: AT, deployTx: TX, out: path.join(tmpGen, 'f.json') })
      expect(gen).to.deep.include({ ok: false, mode: 'generated', problems: ['the node went back: its latest block 150 precedes the snapshot block 151'] })
      expect(fs.existsSync(path.join(tmpGen, 'f.json'))).to.equal(false)
      expect(gen).to.not.have.any.keys('tx', 'safeTxHash')
    } finally {
      fs.rmSync(tmpGen, { recursive: true, force: true })
    }
    // A Safe transaction mined while the checks ran makes the file stale.
    let reads = 0
    const moving = await validateSafeTx((await chain({ nonce: () => (reads++ < 1 ? 5 : 6) })).r, file(), template(), AT, { deployTx: TX })
    expect(moving).to.deep.include({ ok: false, problems: ['VinuSafe.nonce() moved from 5 to 6 during validation: regenerate the file'] })
    // The re-read names the latest block, not the snapshot: here a Safe transaction is mined in block 151 meanwhile.
    let tips = 0
    const later = await chain({ blockNumber: () => (tips++ < 1 ? 150 : 151), nonce: (blockHash: string) => (blockHash === H(151) ? 6 : 5) })
    expect(await validateSafeTx(later.r, file(), template(), AT, { deployTx: TX })).to.deep.include({ ok: false, problems: ['VinuSafe.nonce() moved from 5 to 6 during validation: regenerate the file'] })
    expect(later.seen.blocks[later.seen.blocks.length - 1]).to.deep.equal({ blockHash: H(151), requireCanonical: true })
  })

  it('the Safe file must match its schema exactly, checked before any chain read', async () => {
    const bad: [Record<string, any>, RegExp][] = [
      [{ chainId: 1 }, /^chainId 1 != 207$/],
      [{ chainId: '207' }, /^chainId "207" != 207$/],
      [{ safe: EXPECTED.router }, /^safe: /],
      [{ safe: [EXPECTED.vinuSafe] }, /^safe is not an address string: /],
      [{ to: EXPECTED.router }, /^to: /],
      [{ to: AT.slice(0, 41) }, /^to is not an address string/],
      [{ value: '1' }, /^value: 1 != 0$/],
      [{ value: 0 }, /^value is not a decimal string: 0$/],
      [{ value: [0] }, /^value is not a decimal string/],
      [{ value: '00' }, /^value is not a decimal string/],
      [{ data: '0x8da5cb5b' }, /^data: /],
      [{ data: '0x7' }, /^data is not a hex byte string/],
      [{ operation: 1 }, /^operation 1 != 0 \(CALL\)$/],
      [{ operation: '0' }, /^operation "0" != 0 \(CALL\)$/],
      [{ safeTxGas: '1' }, /^safeTxGas: 1 != 0$/],
      [{ baseGas: 0 }, /^baseGas is not a decimal string/],
      [{ gasPrice: '1' }, /^gasPrice: 1 != 0$/],
      [{ gasToken: EXPECTED.wvc }, /^gasToken: /],
      [{ refundReceiver: EXPECTED.wvc }, /^refundReceiver: /],
      [{ nonce: 5 }, /^nonce is not a decimal string/],
      [{ nonce: 'invalid' }, /^nonce is not a decimal string/],
      [{ safeTxHash: undefined }, /^safeTxHash missing$/],
      [{ safeTxHash: '0x01' }, /^safeTxHash is not a 32-byte hex string/],
      [{ safeTxHash: utils.hexZeroPad('0x01', 32) }, /^safeTxHash is not the hash of the file's fields$/],
      [{ nonce: '6' }, /^safeTxHash is not the hash of the file's fields$/],
      // Formats the schema allows and the hash encoder refuses: a problem like any other, not an exception.
      [{ nonce: '1' + '0'.repeat(80) }, /^safeTxHash cannot be computed: an address has a wrong checksum, or the nonce is too large$/],
      [{ safe: EXPECTED.vinuSafe.replace('A529d', 'a529d') }, /^safeTxHash cannot be computed: /],
      [{ description: 'sign me' }, /^description differs from the template$/],
      [{ nonceRule: undefined }, /^nonceRule missing$/],
      [{ extra: 1 }, /^unknown key extra$/],
    ]
    for (const [over, re] of bad) {
      const c = await chain()
      const v = await validateSafeTx(c.r, JSON.parse(JSON.stringify({ ...file(), ...over })), template(), AT, { deployTx: TX })
      expect(v.ok, JSON.stringify(over)).to.equal(false)
      expect(v.problems.join('\n'), JSON.stringify(over)).to.match(new RegExp(re.source, 'm'))
      expect(c.seen.calls, JSON.stringify(over)).to.equal(0)
    }
    for (const notObject of [null, [], 'x', 1]) {
      expect((await validateSafeTx((await chain()).r, notObject, template(), AT, { deployTx: TX })).problems).to.deep.equal(['the Safe file is not a JSON object'])
    }
  })

  it('the post-accept run does not read the Safe template', async () => {
    const read = fs.readFileSync
    ;(fs as any).readFileSync = (p: any, ...rest: any[]) => {
      if (String(p) === TEMPLATE_PATH) throw new Error('template unreadable')
      return (read as any)(p, ...rest)
    }
    try {
      const post = await runSafeAcceptance((await chain(ACCEPTED)).r, { approvedBytecodeHash: APPROVED, settlement: AT, deployTx: TX, phase: 'post-accept' })
      expect(post).to.deep.include({ ok: true, mode: 'post-accept', problems: [] })
      await runSafeAcceptance((await chain()).r, { approvedBytecodeHash: APPROVED, settlement: AT, deployTx: TX }).then(() => expect.fail('generated without the template'), (e) => expect(e.message).to.equal('template unreadable'))
    } finally {
      ;(fs as any).readFileSync = read
    }
  })

  it('the CLI refuses an empty LO_SAFE_TX and says whether it generated or validated a file', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-cli-'))
    try {
      const out = path.join(tmp, 'gen.json')
      await runSafeAcceptance((await chain()).r, { approvedBytecodeHash: APPROVED, settlement: AT, deployTx: TX, safeTx: '', out }).then(
        () => expect.fail('accepted an empty LO_SAFE_TX'),
        (e) => expect(e.message).to.match(/LO_SAFE_TX is set but empty/)
      )
      expect(fs.existsSync(out)).to.equal(false)
      const gen = await runSafeAcceptance((await chain()).r, { approvedBytecodeHash: APPROVED, settlement: AT, deployTx: TX, out })
      expect(gen).to.deep.include({ ok: true, mode: 'generated', file: out })
      expect(JSON.parse(fs.readFileSync(out, 'utf8'))).to.deep.equal(file())
      // A file already there is never overwritten, and generating stops before any request, passing or not.
      fs.appendFileSync(out, '\n')
      const kept = fs.readFileSync(out, 'utf8')
      for (const over of [{}, { paused: false }]) {
        const c = await chain(over)
        await runSafeAcceptance(c.r, { approvedBytecodeHash: APPROVED, settlement: AT, deployTx: TX, out }).then(
          () => expect.fail('overwrote a file'),
          (e) => expect(e.message).to.match(/gen\.json already exists\. Set LO_SAFE_TX to validate it; or, if it is superseded, make sure nobody signs it/)
        )
        expect(c.seen.requests).to.equal(0)
        expect(fs.readFileSync(out, 'utf8')).to.equal(kept)
      }
      const val = await runSafeAcceptance((await chain()).r, { approvedBytecodeHash: APPROVED, settlement: AT, deployTx: TX, safeTx: out })
      expect(val).to.deep.include({ ok: true, mode: 'validated', file: out })
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
