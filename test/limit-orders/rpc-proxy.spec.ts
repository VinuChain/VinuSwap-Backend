// The read-only fork proxy (scripts/limit-orders/rpc-proxy.js) against a scripted local upstream: dropped responses
// release their upstream slot, Retry-After is capped, only read methods are forwarded, and only state reads pinned to
// a block number are served from its cache. No network access: the upstream is an http server on 127.0.0.1.
import http from 'http'
import path from 'path'
import { AddressInfo } from 'net'
import { ChildProcess, spawn } from 'child_process'
import { expect } from 'chai'

type Handler = (body: any, res: http.ServerResponse) => void

describe('Fork RPC proxy (scripts/limit-orders/rpc-proxy.js)', function () {
  this.timeout(60_000)
  let handler: Handler
  let upstream: http.Server
  let proxy: ChildProcess
  let url: string
  const seen: string[] = []
  const bodies: any[] = [] // what reached the upstream, whole

  before(async () => {
    upstream = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        const body = JSON.parse(raw)
        seen.push(body.method)
        bodies.push(body)
        handler(body, res)
      })
    })
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()))
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
    proxy = spawn(process.execPath, [path.join(__dirname, '../../scripts/limit-orders/rpc-proxy.js'), '0'], {
      env: { ...process.env, LO_UPSTREAM_RPC: upstreamUrl, LO_UPSTREAM_CONCURRENCY: '2', LO_PROXY_MAX_DELAY_MS: '300' },
    })
    url = await new Promise<string>((resolve, reject) => {
      proxy.stdout!.on('data', (d) => {
        const m = String(d).match(/fork RPC proxy on (http:\/\/127\.0\.0\.1:\d+)/)
        if (m) resolve(m[1])
      })
      proxy.on('exit', (code) => reject(new Error(`proxy exited ${code}`)))
    })
  })

  after(() => {
    proxy?.kill()
    upstream?.close()
  })

  beforeEach(() => {
    seen.length = 0
    bodies.length = 0
  })

  const answer = (res: http.ServerResponse, id: unknown, result: unknown) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  }
  const call = async (method: string, params: unknown[] = [], id = 1) =>
    (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) })).json()

  it('releases the upstream slot when a response drops mid-body, more times than the concurrency', async () => {
    let drops = 0
    handler = (body, res) => {
      if (drops < 5) {
        drops++
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' })
        res.write('{"jsonrpc":"2.0","id":')
        setTimeout(() => res.socket!.destroy(), 20)
        return
      }
      answer(res, body.id, '0xcf')
    }
    const out = await Promise.all([1, 2, 3, 4, 5, 6].map((id) => call('eth_chainId', [], id)))
    expect(drops).to.equal(5)
    expect(out.map((o: any) => o.result)).to.deep.equal(Array(6).fill('0xcf'))
  })

  it('never lets LO_PROXY_MAX_DELAY_MS raise the 15 s retry delay cap', async () => {
    // Reads the start line from all of stdout (it can arrive in pieces), then kills the proxy and waits for it to exit.
    const start = (env: string) =>
      new Promise<string>((resolve, reject) => {
        const p = spawn(process.execPath, [path.join(__dirname, '../../scripts/limit-orders/rpc-proxy.js'), '0'], { env: { ...process.env, LO_UPSTREAM_RPC: 'http://127.0.0.1:9', LO_PROXY_MAX_DELAY_MS: env } })
        let out = ''
        let cap: string | undefined
        const timer = setTimeout(() => p.kill(), 10_000)
        p.stdout!.on('data', (d) => {
          out += String(d)
          const m = out.match(/retry delay cap (\d+) ms/)
          if (m && cap === undefined) {
            cap = m[1]
            p.kill()
          }
        })
        p.on('exit', () => {
          clearTimeout(timer)
          if (cap !== undefined) resolve(cap)
          else reject(new Error(`proxy exited without a start line: ${out}`))
        })
      })
    expect(await start('999999')).to.equal('15000')
    expect(await start('')).to.equal('15000')
    expect(await start('300')).to.equal('300')
  })

  it('caps a server-directed Retry-After at the proxy maximum', async () => {
    let first = true
    handler = (body, res) => {
      if (first) {
        first = false
        res.writeHead(429, { 'retry-after': '120' })
        return res.end('slow down')
      }
      answer(res, body.id, '0x1')
    }
    const t0 = Date.now()
    expect((await call('eth_blockNumber')).result).to.equal('0x1')
    expect(Date.now() - t0).to.be.lessThan(5_000) // 300 ms cap here, against the server's 120 s
  })

  it('forwards or caches only a JSON-RPC 2.0 response to the request, never a malformed envelope', async () => {
    const storage = ['0x' + '44'.repeat(20), '0x0', '0x10']
    const raw = (res: http.ServerResponse, body: string) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(body)
    }
    for (const bad of [
      (id: number) => JSON.stringify({ jsonrpc: '2.0', id: id + 1, result: '0x2a' }), // another request's id
      (id: number) => JSON.stringify({ jsonrpc: '1.0', id, result: '0x2a' }),
      (id: number) => JSON.stringify({ id, result: '0x2a' }), // no jsonrpc
      (id: number) => JSON.stringify({ jsonrpc: '2.0', result: '0x2a' }), // no id
      (id: number) => JSON.stringify({ jsonrpc: '2.0', id, result: '0x2a', error: { code: 1, message: 'x' } }), // both
      (id: number) => JSON.stringify({ jsonrpc: '2.0', id }), // neither
      (id: number) => JSON.stringify([{ jsonrpc: '2.0', id, result: '0x2a' }]), // an array
      () => 'not json',
    ]) {
      handler = (body, res) => raw(res, bad(body.id))
      seen.length = 0
      const out = await call('eth_getStorageAt', storage, 7)
      expect(out, bad(7)).to.deep.equal({ jsonrpc: '2.0', id: 7, error: { code: -32603, message: 'upstream returned a malformed JSON-RPC response' } })
      // Not cached: the next request reaches the node again.
      await call('eth_getStorageAt', storage, 7)
      expect(seen, bad(7)).to.have.length(2)
    }
    handler = (body, res) => answer(res, body.id, '0x2a')
    expect(await call('eth_getStorageAt', storage, 7)).to.deep.equal({ jsonrpc: '2.0', id: 7, result: '0x2a' })
  })

  it('forwards only read methods', async () => {
    handler = (body, res) => answer(res, body.id, '0x')
    for (const m of ['eth_sendRawTransaction', 'eth_sendTransaction', 'personal_sign', 'debug_setHead', 'miner_start']) {
      expect((await call(m, ['0x00'])).error, m).to.deep.include({ code: -32601 })
    }
    expect(seen).to.deep.equal([])
  })

  it('forwards a request rebuilt from the checked fields only, whatever else the caller sent, in a batch too', async () => {
    // A node that matches keys case-insensitively (Go's encoding/json does) would act on a second key such as "Method".
    handler = (body, res) => answer(res, body.id, '0x1')
    const send = async (raw: string) => (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw })).json()
    const hidden = [
      '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","Method":"eth_sendRawTransaction","params":["0xdead"]}',
      '{"jsonrpc":"2.0","id":1,"METHOD":"eth_sendRawTransaction","method":"eth_blockNumber","params":["0xdead"]}',
      '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":["0xdead"],"Params":["0xbeef"],"ID":2,"extra":{"method":"eth_sendRawTransaction"}}',
      // JSON.parse keeps the last of two equal keys: the one checked is the one forwarded.
      '{"jsonrpc":"2.0","id":1,"method":"eth_sendRawTransaction","method":"eth_blockNumber","params":["0xdead"]}',
    ]
    const clean = { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: ['0xdead'] }
    for (const raw of hidden) {
      bodies.length = 0
      expect(await send(raw), raw).to.deep.equal({ jsonrpc: '2.0', id: 1, result: '0x1' })
      expect(bodies, raw).to.deep.equal([clean])
    }
    bodies.length = 0
    expect(await send(`[${hidden.join(',')}]`)).to.have.length(hidden.length)
    expect(bodies).to.deep.equal(hidden.map(() => clean))
    // A write by its own name is refused in a batch, next to a read that goes through, and in any other shape.
    bodies.length = 0
    const write = '{"jsonrpc":"2.0","id":2,"method":"eth_sendRawTransaction","params":["0xdead"]}'
    const mixed = await send(`[${write},${hidden[0]}]`)
    expect(mixed[0].error.code).to.equal(-32601)
    expect(mixed[1].result).to.equal('0x1')
    expect(bodies).to.deep.equal([clean])
    bodies.length = 0
    for (const raw of [
      '{"jsonrpc":"2.0","id":2,"method":"eth_blockNumber","method":"eth_sendRawTransaction","params":["0xdead"]}',
      '{"jsonrpc":"2.0","id":2,"method":["eth_blockNumber"],"params":["0xdead"]}',
      '{"jsonrpc":"2.0","id":2,"method":"eth_sendrawtransaction","params":["0xdead"]}',
      '{"jsonrpc":"2.0","id":2,"method":"eth_blockNumber ","params":["0xdead"]}',
      '{"jsonrpc":"2.0","id":2,"Method":"eth_blockNumber","params":["0xdead"]}',
      `[[${write}]]`,
    ]) {
      const out = await send(raw)
      expect((Array.isArray(out) ? out[0] : out).error.code, raw).to.equal(-32601)
    }
    expect(bodies).to.deep.equal([])
  })

  it('never shows the body of an upstream HTTP error: it can repeat a URL that holds a key', async () => {
    handler = (_body, res) => {
      res.writeHead(403, { 'content-type': 'text/html' })
      res.end('denied: https://rpc.example/v1/SECRETKEY')
    }
    expect(await call('eth_chainId')).to.deep.equal({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'upstream HTTP 403 (40-byte body not shown)' } })
  })

  it('caches only state reads pinned to a block number, never eth_call, lookups, logs or null results', async () => {
    let mined = false
    let calls = 0
    handler = (body, res) => {
      if (body.method === 'eth_call') return answer(res, body.id, `0x0${++calls}`)
      if (body.method === 'eth_getTransactionByHash') return answer(res, body.id, mined ? { hash: body.params[0], blockNumber: '0x10' } : null)
      if (body.method === 'eth_getBlockByNumber') return answer(res, body.id, mined ? { number: body.params[0] } : null)
      answer(res, body.id, '0x2a')
    }
    // eth_call pinned to a block: both probes reach the node.
    const pinned = [{ to: '0x' + '11'.repeat(20), data: '0x', gas: '0x5208' }, '0x10']
    expect((await call('eth_call', pinned)).result).to.equal('0x01')
    expect((await call('eth_call', pinned)).result).to.equal('0x02')
    // A transaction or block not there yet is looked up again once it is.
    const tx = '0x' + '22'.repeat(32)
    expect((await call('eth_getTransactionByHash', [tx])).result).to.equal(null)
    expect((await call('eth_getBlockByNumber', ['0x10', false])).result).to.equal(null)
    mined = true
    expect((await call('eth_getTransactionByHash', [tx])).result).to.deep.include({ blockNumber: '0x10' })
    expect((await call('eth_getBlockByNumber', ['0x10', false])).result).to.deep.equal({ number: '0x10' })
    // A transaction that is found is looked up again too: every lookup reaches the node.
    expect((await call('eth_getTransactionByHash', [tx])).result).to.deep.include({ blockNumber: '0x10' })
    expect(seen.filter((m) => m === 'eth_getTransactionByHash')).to.have.length(3)
    // A pinned state read is cached: the second answer comes from the proxy.
    const storage = ['0x' + '33'.repeat(20), '0x0', '0x10']
    await call('eth_getStorageAt', storage)
    await call('eth_getStorageAt', storage)
    expect(seen.filter((m) => m === 'eth_getStorageAt')).to.have.length(1)
    // The same read at 'latest' or by block object, and a pinned log query, reach the node every time.
    const before = seen.length
    for (const [method, params] of [
      ['eth_getStorageAt', ['0x' + '33'.repeat(20), '0x0', 'latest']],
      ['eth_getStorageAt', ['0x' + '33'.repeat(20), '0x0', { blockNumber: '0x10' }]],
      ['eth_getCode', ['0x' + '33'.repeat(20), 'latest']],
      ['eth_getLogs', [{ fromBlock: '0x1', toBlock: '0x10' }]],
    ] as [string, unknown[]][]) {
      await call(method, params)
      await call(method, params)
    }
    expect(seen.length - before).to.equal(8)
  })
})
