// The strict reader the §9.3 handover checks read through (scripts/limit-orders/strict-rpc.ts): over HTTP it takes only
// an HTTP 200 JSON-RPC 2.0 object with the request's id, no error and a result; every result must have its method's
// exact format; view results must be canonical ABI encodings; state reads name their block by hash. No network
// access: the HTTP endpoint is a server on 127.0.0.1.
import http from 'http'
import { AddressInfo } from 'net'
import { expect } from 'chai'
import { utils } from 'ethers'
import { StrictReader, Transport, eip1193Transport, httpTransport } from '../../scripts/limit-orders/strict-rpc'

const HASH = '0x' + 'ab'.repeat(32)
const ADDR = '0x' + '11'.repeat(20)
const rejects = async (p: Promise<unknown>, re: RegExp, label = '') =>
  p.then(
    (v) => expect.fail(`${label} resolved ${JSON.stringify(v)}`),
    (e) => expect(e.message, label).to.match(re)
  )

describe('Strict JSON-RPC reader (scripts/limit-orders/strict-rpc.ts)', function () {
  describe('HTTP transport', () => {
    let server: http.Server
    let url: string
    let reply: (body: any) => { status?: number; text: string }
    before(async () => {
      server = http.createServer((req, res) => {
        let raw = ''
        req.on('data', (c) => (raw += c))
        req.on('end', () => {
          const out = reply(JSON.parse(raw))
          res.writeHead(out.status ?? 200, { 'content-type': 'application/json' })
          res.end(out.text)
        })
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    })
    after(() => server.close())

    it('returns the result of a well-formed answer, null included', async () => {
      reply = (b) => ({ text: JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x2a' }) })
      expect(await httpTransport(url).request('eth_blockNumber', [])).to.equal('0x2a')
      reply = (b) => ({ text: JSON.stringify({ jsonrpc: '2.0', id: b.id, result: null }) })
      expect(await httpTransport(url).request('eth_getTransactionByHash', [HASH])).to.equal(null)
    })

    it('refuses any other answer: a non-200 status, a wrong id, an error member, no result, or not one JSON-RPC 2.0 object', async () => {
      const ok = (b: any, extra: object = {}) => JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x', ...extra })
      const cases: [string, (b: any) => { status?: number; text: string }, RegExp][] = [
        ['HTTP 500 with a result', (b) => ({ status: 500, text: ok(b) }), /HTTP 500 /],
        ['HTTP 429', (b) => ({ status: 429, text: ok(b) }), /HTTP 429/],
        ['HTTP 204', () => ({ status: 204, text: '' }), /HTTP 204/],
        ['another id', (b) => ({ text: JSON.stringify({ jsonrpc: '2.0', id: b.id + 1, result: '0x' }) }), /response id \d+ != request id \d+/],
        ['id as a string', (b) => ({ text: JSON.stringify({ jsonrpc: '2.0', id: String(b.id), result: '0x' }) }), /response id a string of \d+ characters? != request id/],
        ['an error with a result', (b) => ({ text: ok(b, { error: { code: -32000, message: 'execution reverted' } }) }), /error \{"code":-32000/],
        ['no result', (b) => ({ text: JSON.stringify({ jsonrpc: '2.0', id: b.id }) }), /has no result/],
        ['no jsonrpc', (b) => ({ text: JSON.stringify({ id: b.id, result: '0x' }) }), /not JSON-RPC 2\.0/],
        ['a batch', (b) => ({ text: `[${ok(b)}]` }), /not one JSON-RPC object/],
        ['not JSON', () => ({ text: '<html>bad gateway</html>' }), /not JSON/],
      ]
      for (const [label, r, re] of cases) {
        reply = r
        await rejects(httpTransport(url).request('eth_call', []), re, label)
      }
      // An error carries the node's code, so a caller can show it.
      reply = (b) => ({ text: JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { code: -32005, message: 'limit' } }) })
      const err: any = await httpTransport(url).request('eth_call', []).then(
        () => expect.fail('resolved'),
        (e) => e
      )
      expect(err.code).to.equal(-32005)
    })

    it('never puts the URL, which can hold credentials, in an error, even when the endpoint echoes it', async () => {
      const secret = url.replace('http://', 'http://user:s3cret@') + '/key-abc123?token=t0k3n'
      const leak = /s3cret|key-abc123|t0k3n|127\.0\.0\.1/
      const echo = (b: any) => `${url}/key-abc123?token=t0k3n user:s3cret key-abc123 ${b.id}`
      const cases: [string, (b: any) => { status?: number; text: string }, RegExp][] = [
        ['HTTP 500 body', (b) => ({ status: 500, text: echo(b) }), /^eth_blockNumber: HTTP 500 \(\d+-byte body not shown\)$/],
        ['non-JSON body', (b) => ({ text: echo(b) }), /^eth_blockNumber: response is not JSON \(\d+-byte body not shown\)$/],
        ['error member', (b) => ({ text: JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { code: -1, message: echo(b) } }) }), /^eth_blockNumber: error \{.*<redacted>/],
      ]
      // One request per case: its rejection must have the expected form and hold no part of the URL.
      const leakFree = async (p: Promise<unknown>, re: RegExp, label: string) => {
        const e: any = await p.then(
          () => expect.fail(`${label} resolved`),
          (x) => x
        )
        expect(e.message, label).to.match(re).and.not.match(leak)
      }
      for (const [label, r, re] of cases) {
        reply = r
        await leakFree(httpTransport(secret).request('eth_blockNumber', []), re, label)
      }
      // An echoed id or result value is not shown either: only its length.
      reply = (b) => ({ text: JSON.stringify({ jsonrpc: '2.0', id: echo(b), result: '0x1' }) })
      await leakFree(httpTransport(secret).request('eth_chainId', []), /^eth_chainId: response id a string of \d+ characters != request id \d+$/, 'echoed id')
      reply = (b) => ({ text: JSON.stringify({ jsonrpc: '2.0', id: b.id, result: echo(b) }) })
      await leakFree(new StrictReader(httpTransport(secret)).chainId(), /^eth_chainId: a string of \d+ characters is not a quantity$/, 'echoed result')
      reply = (b) => ({ text: JSON.stringify({ jsonrpc: '2.0', id: b.id, result: { url: echo(b) } }) })
      await leakFree(new StrictReader(httpTransport(secret)).call({ to: ADDR, data: '0x' }, HASH), /^eth_call: an object is not byte data$/, 'echoed object')
      // A key that is itself short hex, echoed as a malformed hash, is not shown either.
      const hexKey = '0xdeadbeef5ec2e7'
      reply = (b) => ({ text: JSON.stringify({ jsonrpc: '2.0', id: b.id, result: { number: '0x10', hash: hexKey } }) })
      const e: any = await new StrictReader(httpTransport(`${url}/${hexKey}`)).block(16).then(() => expect.fail('hex key resolved'), (x) => x)
      expect(e.message).to.equal('eth_getBlockByNumber.hash: a string of 16 characters is not a 32-byte hash')
      // A hex key echoed as an oversized quantity, as return data that does not decode, or as non-canonical data.
      const bigKey = '0x' + '9f'.repeat(16)
      reply = (b) => ({ text: JSON.stringify({ jsonrpc: '2.0', id: b.id, result: bigKey }) })
      await leakFree(new StrictReader(httpTransport(`${url}/${bigKey}`)).chainId(), /^eth_chainId: a string of 34 characters is too large$/, 'oversized')
      const rawKey = 'deadbeef5ec2e7'
      const keyLeak = new RegExp(rawKey)
      const paused = new utils.Interface(['function paused() view returns (bool)'])
      for (const [result, re] of [
        ['0x' + rawKey, /^eth_call: paused\(\) returned data that does not decode \(7 bytes\)$/],
        ['0x' + rawKey.padStart(64, '0'), /^eth_call: paused\(\) returned non-canonical data \(32 bytes\)$/],
      ] as [string, RegExp][]) {
        reply = (b) => ({ text: JSON.stringify({ jsonrpc: '2.0', id: b.id, result }) })
        const k: any = await new StrictReader(httpTransport(`${url}/${rawKey}`)).view(paused, ADDR, 'paused', [], HASH).then(() => expect.fail('resolved'), (x) => x)
        expect(k.message).to.match(re).and.not.match(keyLeak)
      }
      // A transport failure (nothing listens on port 9) names neither the host nor the key.
      const down = 'http://user:s3cret@127.0.0.1:9/key-abc123?token=t0k3n'
      await leakFree(httpTransport(down).request('eth_blockNumber', []), /^eth_blockNumber: request failed: /, 'refused')
      // An unparsable URL or another scheme is refused without echoing the input.
      for (const bad of ['not a url key-abc123', 'ftp://user:s3cret@127.0.0.1/key-abc123', 'ws://127.0.0.1/key-abc123']) {
        let msg = ''
        try {
          httpTransport(bad)
        } catch (e: any) {
          msg = e.message
          expect(e.code, bad).to.equal('RPC_URL')
        }
        expect(msg, bad).to.match(/^(invalid RPC URL|RPC URL must be http or https)$/)
      }
    })
  })

  describe('reader formats', () => {
    const fake = (answers: Record<string, unknown | ((params: any[]) => unknown)>) => {
      const seen: { method: string; params: unknown[] }[] = []
      const t: Transport = {
        async request(method, params) {
          seen.push({ method, params })
          const a = answers[method]
          return typeof a === 'function' ? (a as any)(params) : a
        },
      }
      return { r: new StrictReader(t), seen }
    }
    const iface = new utils.Interface(['function paused() view returns (bool)', 'function owner() view returns (address)', 'function nextOrderId() view returns (uint256)'])
    const word = (hex: string) => utils.hexZeroPad(hex, 32)

    it('accepts a view result only as its canonical ABI encoding', async () => {
      const view = (ret: string, fn: string) => fake({ eth_call: ret }).r.view(iface, ADDR, fn, [], HASH)
      expect((await view(word('0x01'), 'paused'))[0]).to.equal(true)
      expect((await view(word('0x00'), 'paused'))[0]).to.equal(false)
      expect((await view(word(ADDR), 'owner'))[0]).to.equal(utils.getAddress(ADDR))
      await rejects(view(word('0x02'), 'paused'), /^eth_call: paused\(\) returned non-canonical data \(32 bytes\)$/, 'bool 2')
      await rejects(view(word('0x' + 'ff'.repeat(32)), 'paused'), /non-canonical/, 'bool all ones')
      await rejects(view('0x' + 'ff'.repeat(12) + '11'.repeat(20), 'owner'), /owner\(\) returned non-canonical data/, 'dirty address')
      await rejects(view(word('0x01') + '00'.repeat(32), 'nextOrderId'), /non-canonical/, 'oversized')
      await rejects(view('0x', 'paused'), /^eth_call: paused\(\) returned data that does not decode \(0 bytes\)$/, 'empty')
      await rejects(view('0x01', 'paused'), /does not decode \(1 bytes\)$/, 'short')
    })

    it('names the block of every state read by hash with requireCanonical, and refuses a malformed hash', async () => {
      const f = fake({ eth_call: word('0x01'), eth_getCode: '0x6000' })
      await f.r.view(iface, ADDR, 'paused', [], HASH)
      await f.r.code(ADDR, HASH)
      expect(f.seen.map((s) => s.params[1])).to.deep.equal([{ blockHash: HASH, requireCanonical: true }, { blockHash: HASH, requireCanonical: true }])
      for (const bad of ['latest', '0x10', HASH.slice(0, 64), '0X' + HASH.slice(2)]) await rejects(f.r.code(ADDR, bad), /is not a 32-byte hash/, bad)
    })

    it('refuses results that are not of their method\'s format', async () => {
      const quantities = ['0x01', '0x', '10', 16, null, '0x' + 'f'.repeat(16)]
      for (const q of quantities) await rejects(fake({ eth_blockNumber: q }).r.blockNumber(), /eth_blockNumber: .* is (not a quantity|too large)/, String(q))
      for (const d of ['0x1', 'abc', null, 1]) await rejects(fake({ eth_call: d }).r.call({ to: ADDR, data: '0x' }, HASH), /is not byte data/, String(d))
      // A block must be the one asked for, with a hash.
      await rejects(fake({ eth_getBlockByNumber: { number: '0x11', hash: HASH } }).r.block(16), /asked for block 16, got 17/)
      await rejects(fake({ eth_getBlockByNumber: { number: '0x10', hash: '0x12' } }).r.block(16), /is not a 32-byte hash/)
      await rejects(fake({ eth_getBlockByNumber: null }).r.block(16), /block 16 not found/)
      expect(await fake({ eth_getBlockByNumber: { number: '0x10', hash: HASH } }).r.block(16)).to.deep.equal({ number: 16, hash: HASH })
      // Transactions and receipts: every field in its format; null means not found.
      const tx = { hash: HASH, from: ADDR, to: null, input: '0x6000', blockNumber: '0x10', blockHash: HASH }
      expect(await fake({ eth_getTransactionByHash: tx }).r.tx(HASH)).to.deep.equal({ ...tx, from: utils.getAddress(ADDR), blockNumber: 16 })
      expect(await fake({ eth_getTransactionByHash: null }).r.tx(HASH)).to.equal(null)
      for (const bad of [{ from: ADDR.slice(0, 41) }, { input: '0x1' }, { hash: '0x12' }, { blockNumber: 16 }, { to: 'nobody' }]) {
        await rejects(fake({ eth_getTransactionByHash: { ...tx, ...bad } }).r.tx(HASH), /is not/, JSON.stringify(bad))
      }
      await rejects(fake({ eth_getTransactionByHash: 'yes' }).r.tx(HASH), /not an object/)
      const receipt = { transactionHash: HASH, contractAddress: ADDR, status: '0x1', blockNumber: '0x10', blockHash: HASH }
      expect(await fake({ eth_getTransactionReceipt: receipt }).r.receipt(HASH)).to.deep.equal({ ...receipt, contractAddress: utils.getAddress(ADDR), status: 1, blockNumber: 16 })
      await rejects(fake({ eth_getTransactionReceipt: { ...receipt, status: '0x2' } }).r.receipt(HASH), /^eth_getTransactionReceipt: status is neither 0 nor 1$/)
      for (const bad of [{ status: '0x2' }, { status: 1 }, { contractAddress: '0x' }, { blockHash: null }]) {
        await rejects(fake({ eth_getTransactionReceipt: { ...receipt, ...bad } }).r.receipt(HASH), /status|is not/, JSON.stringify(bad))
      }
    })

    it('refuses one block hash at two heights, whichever method names them', async () => {
      const at = (p: any[]) => ({ number: p[0], hash: HASH })
      const blocks = fake({ eth_getBlockByNumber: at }).r
      expect(await blocks.block(16)).to.deep.equal({ number: 16, hash: HASH })
      expect(await blocks.block(16)).to.deep.equal({ number: 16, hash: HASH }) // the same height again
      await rejects(blocks.block(17), new RegExp(`^eth_getBlockByNumber: block hash ${HASH} names both block 16 and block 17$`))
      const upper = fake({ eth_getBlockByNumber: (p: any[]) => ({ number: p[0], hash: p[0] === '0x10' ? HASH : '0x' + HASH.slice(2).toUpperCase() }) }).r
      await upper.block(16)
      await rejects(upper.block(17), /names both block 16 and block 17$/) // compared without case
      const log = { address: ADDR, topics: [HASH], data: '0x', blockNumber: '0x11', blockHash: HASH, logIndex: '0x0', transactionHash: HASH, removed: false }
      const tx = { hash: HASH, from: ADDR, to: null, input: '0x', blockNumber: '0x11', blockHash: HASH }
      const receipt = { transactionHash: HASH, contractAddress: ADDR, status: '0x1', blockNumber: '0x11', blockHash: HASH }
      const after16 = async (call: (r: StrictReader) => Promise<unknown>, re: RegExp) => {
        const f = fake({ eth_getBlockByNumber: at, eth_getLogs: [log], eth_getTransactionByHash: tx, eth_getTransactionReceipt: receipt }).r
        await f.block(16)
        await rejects(call(f), re)
      }
      await after16((r) => r.logs(ADDR, [HASH], 16, 32), /^eth_getLogs: block hash .* names both block 16 and block 17$/)
      await after16((r) => r.tx(HASH), /^eth_getTransactionByHash: block hash .* names both block 16 and block 17$/)
      await after16((r) => r.receipt(HASH), /^eth_getTransactionReceipt: block hash .* names both block 16 and block 17$/)
    })

    it('refuses a log answer that is not an array of this address\'s logs inside the range', async () => {
      const log = { address: ADDR, topics: [HASH], data: '0x', blockNumber: '0x10', blockHash: HASH, logIndex: '0x0', transactionHash: HASH, removed: false }
      const logs = (answer: unknown) => fake({ eth_getLogs: answer }).r.logs(ADDR, [HASH], 16, 32)
      expect(await logs([log])).to.deep.equal([{ address: utils.getAddress(ADDR), topics: [HASH], data: '0x', blockNumber: 16, blockHash: HASH, logIndex: 0, transactionHash: HASH }])
      expect(await logs([])).to.deep.equal([])
      await rejects(logs(null), /not an array/)
      await rejects(logs({}), /not an array/)
      await rejects(logs([{ ...log, address: '0x' + '22'.repeat(20) }]), /a log from 0x2222/)
      await rejects(logs([{ ...log, blockNumber: '0x21' }]), /a log in block 33, outside 16-32/)
      await rejects(logs([{ ...log, blockNumber: '0xf' }]), /outside 16-32/)
      // A removed log, or one whose removed flag is missing or not a boolean, is refused.
      await rejects(logs([{ ...log, removed: true }]), /removed = true, not false/)
      await rejects(logs([{ ...log, removed: undefined }]), /removed = undefined, not false/)
      await rejects(logs([{ ...log, removed: 'false' }]), /removed = a string of 5 characters, not false/)
      await rejects(logs([{ ...log, topics: ['0x12'] }]), /is not a 32-byte hash/)
      await rejects(logs([{ ...log, topics: ['0X' + 'ab'.repeat(32)] }]), /is not a 32-byte hash/) // the prefix is literal 0x
      await rejects(logs([{ ...log, topics: 'x' }]), /topics is not a non-empty array/)
      await rejects(logs([{ ...log, topics: [] }]), /topics is not a non-empty array/)
      await rejects(logs([{ ...log, topics: ['0x' + 'cd'.repeat(32)] }]), /a log with topic 0xcdcd.*which was not asked for/)
      await rejects(logs([{ ...log, blockHash: null }]), /log\.blockHash.*is not/)
      await rejects(logs([{ ...log, logIndex: 0 }]), /log\.logIndex.*is not/)
      await rejects(logs(['x']), /a log is not an object/)
      const f = fake({ eth_getLogs: [] })
      await f.r.logs(ADDR, [HASH], 16, 32)
      expect(f.seen[0].params).to.deep.equal([{ address: ADDR, topics: [[HASH]], fromBlock: '0x10', toBlock: '0x20' }])
    })

    it('an EIP-1193 provider must give a result', async () => {
      await rejects(eip1193Transport({ request: async () => undefined }).request('eth_chainId', []), /has no result/)
      expect(await eip1193Transport({ request: async () => '0xcf' }).request('eth_chainId', [])).to.equal('0xcf')
    })
  })
})
