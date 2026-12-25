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
import { TEMPLATE_PATH, SELECTORS, EXPECTED, MAYBE_SENT, STEP2_ABANDON, STEP2_NOT_SENT, STEP3_CHECK, UNDECIDED_SENT, artifactInfo, errorText, sendStep, signerCall, step3NotSent, checkDeployment, deploy, waitSent, creationData, deployTxChecks, nominate, postDeployReads, simulateAcceptance, stateChecks, validateSafeTx } from '../../scripts/limit-orders/handover-lib'
import { advice, errorAdvice, runSafeAcceptance } from '../../scripts/limit-orders/safe-acceptance'
import { HANG_BEFORE_HASH, refuseSend } from '../../scripts/limit-orders/deploy'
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
  const timeout = () => Object.assign(new Error('timeout'), { code: 'TIMEOUT' })
  const zero = ethers.constants.AddressZero
  let lo: utils.Interface
  const SAFE_I = new utils.Interface([
    'function nonce() view returns (uint256)',
    'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
  ])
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
      nonce: 5, safeTxHash: utils.hexZeroPad('0x5afe', 32), acceptance: '0x',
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
          case 'eth_getBlockByNumber': return { number: params[0], hash: v('blockHash', Number(params[0])) }
          case 'eth_getTransactionByHash': return v('tx')
          case 'eth_getTransactionReceipt': return v('receipt')
          case 'eth_getCode': seen.blocks.push(params[1]); return v('code')
          case 'eth_call': {
            const [t, block] = params
            seen.blocks.push(block)
            seen.calls++
            if (t.data === SELECTORS.acceptOwnership && t.from === EXPECTED.vinuSafe) return v('acceptance')
            if (utils.getAddress(t.to) === EXPECTED.vinuSafe) {
              const f = SAFE_I.getFunction(t.data.slice(0, 10))
              return SAFE_I.encodeFunctionResult(f, [v(f.name === 'nonce' ? 'nonce' : 'safeTxHash')])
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
  const file = () => ({ ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')), to: AT, nonce: '5', safeTxHash: utils.hexZeroPad('0x5afe', 32) })
  const template = () => JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8'))
  const snap150 = { number: 150, hash: H(150) }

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
    expect(pre).to.match(/Otherwise follow §9\.3 step 4: if the reasons show the contract unpaused or an order placed, the Deployer EOA first pauses it and checks paused\(\) == true, and any order follows §9\.4 steps 2-3; then abandon this deployment and restart from step 1\.$/)
    const post = advice({ ok: false, problems: ['x'] }, true)!
    expect(post).to.match(/^STOP: a post-acceptance check failed\. Do not publish and do not unpause\. Only if every reason is a wrong input, a failed request or a node that is behind, /)
    expect(post).to.match(/Otherwise follow §9\.3 step 4: pause from the Safe if unpaused/)
    // A run that did not complete gets the same per-phase rule over the error and the problems it carries.
    expect(errorAdvice(false)).to.match(/^STOP: the check did not complete\. Do not sign or execute\. .*Only if every reason is a wrong input, a stale file, a failed request, a node that is behind or a step not yet run, .*abandon this deployment/)
    expect(errorAdvice(true)).to.match(/^STOP: the check did not complete\. Do not publish and do not unpause\. .*pause from the Safe now\. Only if every reason is a wrong input, a failed request or a node that is behind, .*pause from the Safe if unpaused/)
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
    expect(s.reads).to.deep.include({ block: 150, blockHash: H(150) })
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
    expect(reported).to.deep.equal([{ txHash: H(5), address: utils.getContractAddress({ from: real.address, nonce: 0 }) }])
    expect(d.code).to.equal('TIMEOUT')
    expect(d.message).to.equal(`deployed ${utils.getContractAddress({ from: real.address, nonce: 0 })} in ${H(5)}, but waiting for its receipt failed (TIMEOUT: timed out). ${STEP2_ABANDON}`)
    expect(STEP2_ABANDON).to.match(/^This run sent no nomination\. Do not run send mode again to retry: it deploys a new contract\./)
    // It claims nothing about the deployment's state, which the problems report, and sends a used one to incident handling.
    expect(STEP2_ABANDON).to.not.match(/paused and empty/)
    expect(STEP2_ABANDON).to.match(/handle it as an incident first: the Deployer EOA pauses it and checks paused\(\) == true, and any order follows spec §9\.4 steps 2-3\.$/)
    // A deployment that may still be pending is undecided, and one that reverted or was replaced created nothing.
    expect(STEP2_ABANDON).to.contain(` Check the deployment on an explorer. ${UNDECIDED_SENT} If it reverted or was replaced, this run created no contract: restart from step 1. Once it has created the contract, abandon this deployment`)
    expect(STEP3_CHECK).to.contain(` Check this nomination on an explorer. ${UNDECIDED_SENT} If it succeeded, continue with safe-acceptance.ts (step 4)`)
    // A dropped transaction has a way out (a self-transfer at its nonce), and both hash rows of README step 1 say the same.
    expect(UNDECIDED_SENT).to.match(/after 10 minutes, the Deployer EOA may settle it by sending a zero-value transfer to itself at that same nonce with a higher gas price: whichever of the two is mined decides, and a mined self-transfer counts as a replacement\.$/)
    const readme = fs.readFileSync(path.join(__dirname, '../../docs/limit-orders/handover/README.md'), 'utf8')
    expect(readme.split(UNDECIDED_SENT).length - 1, 'README step 1 hash rows').to.equal(2)
    expect(readme).to.not.contain('wait as above')
    // Step 3's receipt: the nomination is sent, its receipt request fails.
    const sender = { sendTransaction: async () => ({ hash: H(6), wait: async () => { throw timeout() } }) } as any
    const nominated: unknown[] = []
    const n = await fail(nominate(sender, AT, (await chain()).r, (x) => nominated.push(x)))
    expect(nominated).to.deep.equal([{ txHash: H(6) }])
    expect(n.message).to.equal(`nominated ${EXPECTED.vinuSafe} in ${H(6)}, but waiting for its receipt failed (TIMEOUT: timed out). ${STEP3_CHECK}`)
    // The send itself fails. ethers broadcasts, then looks the transaction up: a failed lookup carries the hash in
    // transactionHash, and a lost broadcast reply carries none. Each names what to do next; a node message, which can
    // carry the RPC URL, is never shown.
    const leaky = (extra: object) => Object.assign(new Error('could not reach https://user:s3cret@rpc.example/KEY123?key=AAbb+CCdd'), { code: 'SERVER_ERROR' }, extra)
    const deploySend = (extra: object) => Object.assign(Object.create(Object.getPrototypeOf(real)), real, { sendTransaction: async () => { throw leaky(extra) } })
    const withHash = await fail(deploy(deploySend({ transactionHash: H(8) })))
    expect(withHash.message).to.equal(`the deployment was sent in ${H(8)}, but the send did not complete (SERVER_ERROR: message not shown). ${STEP2_ABANDON}`)
    const noHash = await fail(deploy(deploySend({})))
    expect(noHash.message).to.equal(`the deployment failed (SERVER_ERROR: message not shown). ${MAYBE_SENT} If it was broadcast: ${STEP2_ABANDON} ${STEP2_NOT_SENT}`)
    expect(STEP2_NOT_SENT).to.equal('If it was not broadcast, nothing is on chain: restart from step 1.')
    // A sent nomination that is still pending is undecided: wait, never abandon or continue on it yet.
    expect(UNDECIDED_SENT).to.match(/^If it is still pending or not yet visible, it is undecided: wait until it is mined, or until another transaction from the Deployer EOA uses its nonce \(a replacement\)\./)
    expect(STEP3_CHECK).to.contain(UNDECIDED_SENT)
    // A replaced nomination means the Deployer EOA sent something else, so the deployment is paused first if unpaused.
    expect(STEP3_CHECK).to.match(/if it reverted or was replaced, abandon this deployment \(pause it first if it is unpaused: a replacement means the Deployer EOA sent something else\) and restart from step 1\.$/)
    const nominateSend = (extra: object) => ({ sendTransaction: async () => { throw leaky(extra) } }) as any
    const nHash = await fail(nominate(nominateSend({ transactionHash: H(9) }), AT, (await chain()).r))
    expect(nHash.message).to.equal(`the nomination of ${EXPECTED.vinuSafe} was sent in ${H(9)}, but the send did not complete (SERVER_ERROR: message not shown). ${STEP3_CHECK}`)
    const nNoHash = await fail(nominate(nominateSend({}), AT, (await chain()).r))
    expect(nNoHash.message).to.equal(`the nomination of ${EXPECTED.vinuSafe} failed (SERVER_ERROR: message not shown). ${MAYBE_SENT} If it was broadcast: ${STEP3_CHECK} ${step3NotSent(AT)}`)
    // Not broadcast, the nomination leaves a live deployment: it is named, abandoned, and send mode is never rerun for it.
    expect(step3NotSent(AT)).to.match(new RegExp(`^If it was not broadcast, the deployment at ${AT} is live, not nominated and still owned by the Deployer EOA: abandon it \\(pause it first if it is unpaused\\) and restart from step 1\\. Never run send mode again`))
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
    // Step 2's checks: a failed read, and a problem, both name the deployment; the reads are shown first.
    const dep = { address: AT, txHash: TX, block: 100 }
    const shown: unknown[] = []
    const read = await fail(checkDeployment((await chain({ pendingOwner: zero, paused: false, owner: () => { throw timeout() } })).r, dep, EXPECTED.deployer, (x) => shown.push(x)))
    expect(read.code).to.equal('TIMEOUT')
    expect(read.message).to.equal(`step 2 reads failed after deploying ${AT} in ${TX}: timeout [problems found before this failure: paused() != true]. ${STEP2_ABANDON}`)
    expect(shown).to.deep.equal([])
    const bad = await fail(checkDeployment((await chain()).r, dep, EXPECTED.deployer, (x) => shown.push(x)))
    expect(bad.message).to.equal(`step 2 checks failed for ${AT} (${TX}): pendingOwner() != 0. ${STEP2_ABANDON}`)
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
    expect(refuseSend({ ...ok, approved: undefined })).to.match(/^creation bytecode hash 0x0+c0de != LO_APPROVED_BYTECODE_HASH \(unset\)$/)
    expect(refuseSend({ ...ok, approved: '' })).to.match(/\(unset\)$/)
    expect(refuseSend({ ...ok, approved: utils.hexZeroPad('0x01', 32) })).to.match(/^creation bytecode hash /)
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
            (e) => expect(e.message).to.equal('set LO_APPROVED_BYTECODE_HASH to the creation bytecode hash the audit (#28) approved, as deploy.ts requires')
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
      [{ safeTxHash: utils.hexZeroPad('0x01', 32) }, [/^safeTxHash 0x0*5afe != 0x0+1$/]],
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
    } finally {
      fs.rmSync(tmpGen, { recursive: true, force: true })
    }
    // A Safe transaction mined while the checks ran makes the file stale.
    let reads = 0
    const moving = await validateSafeTx((await chain({ nonce: () => (reads++ < 1 ? 5 : 6) })).r, file(), template(), AT, { deployTx: TX })
    expect(moving).to.deep.include({ ok: false, problems: ['VinuSafe.nonce() moved from 5 to 6 during validation: regenerate the file'] })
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
      const val = await runSafeAcceptance((await chain()).r, { approvedBytecodeHash: APPROVED, settlement: AT, deployTx: TX, safeTx: out })
      expect(val).to.deep.include({ ok: true, mode: 'validated', file: out })
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
