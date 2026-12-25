// Local JSON-RPC proxy for the chain-207 fork suites: retries rate limits and transient failures with backoff, and
// caches only the state reads a fork makes at a block number (code, storage, balance, nonce and the block itself, which
// cannot change once that block exists). Everything else, eth_call included, goes to the node every time.
//
//   node scripts/limit-orders/rpc-proxy.js [port=8547]   (port 0 picks a free one; the start line names it)
//   VINUSWAP_RPC_URL=http://127.0.0.1:8547 LO_FORK=1 npx hardhat test test/limit-orders/<suite>.fork.spec.ts
//
// Read-only by construction: it forwards only the read methods in ALLOWED and refuses every other method, and what it
// forwards is a new request built from the checked method, the id and the params, never the caller's object. A node that
// matches keys case-insensitively would otherwise act on a second key such as "Method". The upstream defaults to
// https://rpc.vinuchain.org (override with LO_UPSTREAM_RPC, http or https). A fork fetches storage in parallel bursts and the public
// RPC limits the request rate, so at most LO_UPSTREAM_CONCURRENCY (default 2) requests are in flight upstream at once.
const http = require('http')
const https = require('https')

const UPSTREAM = new URL(process.env.LO_UPSTREAM_RPC || 'https://rpc.vinuchain.org')
const PORT = Number(process.argv[2] || 8547)
const MAX_TRIES = 12
const CONCURRENCY = Math.max(1, Number(process.env.LO_UPSTREAM_CONCURRENCY) || 2)
// Every retry delay, a server's Retry-After included, is capped at 15 s. LO_PROXY_MAX_DELAY_MS can only lower the cap,
// for the proxy's own test (test/limit-orders/rpc-proxy.spec.ts).
const MAX_DELAY_MS = Math.min(15_000, Math.max(1, Number(process.env.LO_PROXY_MAX_DELAY_MS) || 15_000))
// What a Hardhat fork, ethers' StaticJsonRpcProvider and the parity script read. Nothing here can change chain state.
const ALLOWED = new Set([
  'eth_blockNumber', 'eth_chainId', 'net_version', 'web3_clientVersion', 'eth_gasPrice', 'eth_feeHistory', 'eth_maxPriorityFeePerGas',
  'eth_getBlockByNumber', 'eth_getBlockByHash', 'eth_getBalance', 'eth_getCode', 'eth_getStorageAt', 'eth_getTransactionCount',
  'eth_getTransactionByHash', 'eth_getTransactionReceipt', 'eth_getLogs', 'eth_call', 'eth_estimateGas',
])
const cache = new Map()
const stats = { requests: 0, cacheHits: 0, retries: 0, refused: 0, failures: 0, refusedMethods: {} }

const isHexBlock = (v) => typeof v === 'string' && /^0x[0-9a-f]+$/i.test(v) && v.length <= 18

// Cacheable: a state read pinned to a block number, the form a Hardhat fork uses. Nothing else.
function cacheable(req) {
  const p = req.params || []
  switch (req.method) {
    case 'eth_getBlockByNumber':
      return isHexBlock(p[0])
    case 'eth_getStorageAt':
      return isHexBlock(p[2])
    case 'eth_getBalance':
    case 'eth_getCode':
    case 'eth_getTransactionCount':
      return isHexBlock(p[1])
    default:
      return false
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Upstream slots: post() waits for a free one, so bursts from the fork queue here instead of tripping the rate limit.
let inFlight = 0
const waiting = []
async function withSlot(fn) {
  // A released slot passes straight to the next waiter (inFlight unchanged), so a new caller can never overtake it.
  if (inFlight >= CONCURRENCY) await new Promise((r) => waiting.push(r))
  else inFlight++
  try {
    return await fn()
  } finally {
    const next = waiting.shift()
    if (next) next()
    else inFlight--
  }
}

function post(body) {
  return withSlot(() => postNow(body))
}

function postNow(body) {
  return new Promise((resolve, reject) => {
    const req = (UPSTREAM.protocol === 'http:' ? http : https).request(
      { hostname: UPSTREAM.hostname, port: UPSTREAM.port || (UPSTREAM.protocol === 'http:' ? 80 : 443), path: UPSTREAM.pathname + UPSTREAM.search, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, timeout: 30_000 },
      (res) => {
        let data = ''
        res.on('data', (c) => (data += c))
        // A connection dropped mid-body reports on the response, not the request: without these the promise never
        // settles and the upstream slot is never released.
        res.on('error', reject)
        res.on('aborted', () => reject(new Error('upstream aborted the response')))
        res.on('end', () => {
          if (res.complete) resolve({ status: res.statusCode, data, retryAfter: Number(res.headers['retry-after']) || 0 })
          else reject(new Error('upstream response ended before it was complete'))
        })
      }
    )
    req.on('timeout', () => req.destroy(new Error('upstream timeout')))
    req.on('error', reject)
    req.end(body)
  })
}

async function forward(single) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: single.id, method: single.method, params: single.params })
  for (let attempt = 1; ; attempt++) {
    let res
    try {
      res = await post(body)
    } catch (e) {
      res = { status: 0, data: '', retryAfter: 0 }
    }
    if (res.status === 200) return res.data
    if (attempt >= MAX_TRIES || !(res.status === 0 || res.status === 429 || res.status >= 500)) {
      stats.failures++
      // Never the body or Node's own message: an error page can repeat the upstream URL, whose path or query can hold a key.
      const why = res.status === 0 ? 'upstream request failed' : `upstream HTTP ${res.status} (${Buffer.byteLength(res.data)}-byte body not shown)`
      return JSON.stringify({ jsonrpc: '2.0', id: single.id, error: { code: -32603, message: why } })
    }
    stats.retries++
    const delay = res.retryAfter > 0 ? res.retryAfter * 1000 : 250 * 2 ** (attempt - 1)
    await sleep(Math.min(delay, MAX_DELAY_MS))
  }
}

async function handle(received) {
  stats.requests++
  // Only these fields are read, once, and only they are used from here on.
  const { id, method, params } = received
  const single = { id, method, params }
  if (typeof method !== 'string' || !ALLOWED.has(method)) {
    stats.refused++
    stats.refusedMethods[single.method] = (stats.refusedMethods[single.method] || 0) + 1
    return { jsonrpc: '2.0', id: single.id, error: { code: -32601, message: `${single.method} refused by the read-only fork proxy` } }
  }
  const key = cacheable(single) ? JSON.stringify([single.method, single.params]) : null
  if (key && cache.has(key)) {
    stats.cacheHits++
    return { jsonrpc: '2.0', id: single.id, result: cache.get(key) }
  }
  const out = envelope(single, await forward(single))
  // Errors are never cached: a missing trie node means the block left the RPC's state window, and the caller forks afresh.
  // A null result (a block or object the node does not have yet) is never cached either.
  if (key && out.error === undefined && out.result !== null) cache.set(key, out.result)
  return out
}

// The upstream's answer, forwarded only if it is a JSON-RPC 2.0 response to this request: an object with jsonrpc
// "2.0", the request's id, and exactly one of result and error. Anything else is never forwarded or cached; the caller
// gets an error instead.
function envelope(single, data) {
  let out
  try {
    out = JSON.parse(data)
  } catch (e) {
    out = undefined
  }
  const has = (k) => out && Object.prototype.hasOwnProperty.call(out, k)
  const ok =
    out && typeof out === 'object' && !Array.isArray(out) && out.jsonrpc === '2.0' && has('id') && out.id === single.id && has('result') !== has('error') && (!has('result') || out.result !== undefined)
  if (ok) return out
  stats.failures++
  return { jsonrpc: '2.0', id: single.id, error: { code: -32603, message: 'upstream returned a malformed JSON-RPC response' } }
}

http
  .createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', async () => {
      try {
        const parsed = JSON.parse(raw)
        const out = Array.isArray(parsed) ? await Promise.all(parsed.map(handle)) : await handle(parsed)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(out))
      } catch (e) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: String(e && e.message) } }))
      }
    })
  })
  // Only the upstream's scheme and host: its path or query can hold credentials.
  .listen(PORT, '127.0.0.1', function () {
    console.log(`fork RPC proxy on http://127.0.0.1:${this.address().port} -> ${UPSTREAM.protocol}//${UPSTREAM.host} (retry delay cap ${MAX_DELAY_MS} ms)`)
  })

const counters = (label) => console.log(`[proxy] ${label}${new Date().toISOString()} ${JSON.stringify({ ...stats, cached: cache.size })}`)
setInterval(() => counters(''), 30_000).unref()
// The totals, printed once when the proxy is stopped.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    counters('final ')
    process.exit(0)
  })
}
