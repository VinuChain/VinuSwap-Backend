// The fork helpers' provenance checks and setup retries, against stub RPCs (no network).
import { expect } from 'chai'
import { ForkCheckError, Rpc, upstreamBlock, withSetupRetries } from './shared/fork'

const HASH = '0x' + 'ab'.repeat(32)

// A stub upstream answering with `chainId`; records every method asked.
function stub(chainId: string, asked: string[] = []): Rpc {
  return {
    async send(method: string, params: unknown[]) {
      asked.push(method)
      if (method === 'eth_chainId') return chainId
      if (method === 'eth_blockNumber') return '0x10'
      if (method === 'eth_getBlockByNumber') return { number: params[0], hash: HASH, timestamp: '0x64' }
      throw new Error(`unexpected ${method}`)
    },
  }
}

async function rejection(p: Promise<unknown>): Promise<Error> {
  return p.then(
    () => expect.fail('resolved'),
    (e) => e
  )
}

describe('Fork helpers: upstream provenance and setup retries', () => {
  const saved = process.env.LO_FORK_BLOCK
  afterEach(() => {
    if (saved === undefined) delete process.env.LO_FORK_BLOCK
    else process.env.LO_FORK_BLOCK = saved
  })

  it('refuses an upstream that reports a chain id other than 207, before reading any block', async () => {
    delete process.env.LO_FORK_BLOCK
    const asked: string[] = []
    const e = await rejection(upstreamBlock(stub('0x7a69', asked))) // 31337, a development chain
    expect(e).to.be.instanceOf(ForkCheckError)
    expect(e.message).to.equal('the upstream RPC reports chain id 31337, not 207')
    expect(asked).to.deep.equal(['eth_chainId'])
  })

  it('reads the latest block (or LO_FORK_BLOCK) with its hash from a chain-207 upstream', async () => {
    delete process.env.LO_FORK_BLOCK
    const asked: string[] = []
    expect(await upstreamBlock(stub('0xcf', asked))).to.deep.equal({ number: 16, hash: HASH, timestamp: 100 })
    expect(asked).to.deep.equal(['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber'])
    process.env.LO_FORK_BLOCK = '12'
    const pinned: string[] = []
    expect(await upstreamBlock(stub('0xcf', pinned))).to.deep.equal({ number: 12, hash: HASH, timestamp: 100 })
    expect(pinned).to.deep.equal(['eth_chainId', 'eth_getBlockByNumber'])
  })

  it('refuses a malformed LO_FORK_BLOCK without asking the upstream anything', async () => {
    // 2^53 + 1 is all digits but not a safe integer: Number() would round it to another block.
    for (const bad of ['latest', '9007199254740993', '1000000000000000000000']) {
      process.env.LO_FORK_BLOCK = bad
      const asked: string[] = []
      const e = await rejection(upstreamBlock(stub('0xcf', asked)))
      expect(e, bad).to.be.instanceOf(ForkCheckError)
      expect(e.message).to.equal(`LO_FORK_BLOCK must be a block number, got "${bad}"`)
      expect(asked, bad).to.deep.equal([])
    }
  })

  describe('withSetupRetries', () => {
    const warn = console.warn
    beforeEach(() => {
      console.warn = () => undefined
    })
    afterEach(() => {
      console.warn = warn
    })

    it('forks afresh after a transient failure, up to the attempt limit', async () => {
      let calls = 0
      expect(await withSetupRetries(async () => (++calls < 3 ? Promise.reject(new Error('timeout')) : 'ok'))).to.equal('ok')
      expect(calls).to.equal(3)
      calls = 0
      const e = await rejection(withSetupRetries(async () => (++calls, Promise.reject(new Error('rate limited')))))
      expect(e.message).to.equal('rate limited')
      expect(calls).to.equal(3)
    })

    it('never retries a failed provenance check', async () => {
      let calls = 0
      const e = await rejection(withSetupRetries(async () => (++calls, Promise.reject(new ForkCheckError('wrong chain')))))
      expect(e).to.be.instanceOf(ForkCheckError)
      expect(calls).to.equal(1)
    })
  })
})
