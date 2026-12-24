// Local JSON-RPC proxy for the chain-207 fork suites: retries rate limits and transient failures with backoff, and
// caches responses that name an explicit block number (immutable once that block exists).
//
//   node scripts/limit-orders/rpc-proxy.js [port=8547]
//   VINUSWAP_RPC_URL=http://127.0.0.1:8547 LO_FORK=1 npx hardhat test test/limit-orders/<suite>.fork.spec.ts
//
// Read-only by construction: it refuses every method that could send a transaction. The upstream defaults to
// https://rpc.vinuchain.org (override with LO_UPSTREAM_RPC). A fork fetches storage in parallel bursts and the public
// RPC limits the request rate, so at most LO_UPSTREAM_CONCURRENCY (default 2) requests are in flight upstream at once.
const http = require('http')
const https = require('https')

const UPSTREAM = new URL(process.env.LO_UPSTREAM_RPC || 'https://rpc.vinuchain.org')
const PORT = Number(process.argv[2] || 8547)
const MAX_TRIES = 12
const CONCURRENCY = Math.max(1, Number(process.env.LO_UPSTREAM_CONCURRENCY) || 2)
const REFUSED = new Set(['eth_sendRawTransaction', 'eth_sendTransaction', 'eth_sign', 'eth_signTransaction', 'personal_sign'])
const cache = new Map()
const stats = { requests: 0, cacheHits: 0, retries: 0, refused: 0, failures: 0 }

const isHexBlock = (v) => typeof v === 'string' && /^0x[0-9a-f]+$/i.test(v) && v.length <= 18
const isBlockObj = (v) => v && typeof v === 'object' && (isHexBlock(v.blockNumber) || typeof v.blockHash === 'string')

// A request is cacheable when its result cannot change: it pins a block by number or hash.
function cacheable(req) {
  const p = req.params || []
  switch (req.method) {
    case 'eth_chainId':
    case 'net_version':
      return true
    case 'eth_getBlockByNumber':
    case 'eth_getBlockByHash':
    case 'eth_getTransactionByHash':
      return req.method !== 'eth_getBlockByNumber' || isHexBlock(p[0])
    case 'eth_getStorageAt':
      return isHexBlock(p[2]) || isBlockObj(p[2])
    case 'eth_getBalance':
    case 'eth_getCode':
    case 'eth_getTransactionCount':
    case 'eth_call':
      return isHexBlock(p[1]) || isBlockObj(p[1])
    case 'eth_getLogs':
      return p[0] && isHexBlock(p[0].fromBlock) && isHexBlock(p[0].toBlock)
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
    const req = https.request(
      { hostname: UPSTREAM.hostname, port: UPSTREAM.port || 443, path: UPSTREAM.pathname + UPSTREAM.search, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, timeout: 30_000 },
      (res) => {
        let data = ''
        res.on('data', (c) => (data += c))
        res.on('end', () => resolve({ status: res.statusCode, data, retryAfter: Number(res.headers['retry-after']) || 0 }))
      }
    )
    req.on('timeout', () => req.destroy(new Error('upstream timeout')))
    req.on('error', reject)
    req.end(body)
  })
}

async function forward(single) {
  const body = JSON.stringify(single)
  for (let attempt = 1; ; attempt++) {
    let res
    try {
      res = await post(body)
    } catch (e) {
      res = { status: 0, data: String(e && e.message), retryAfter: 0 }
    }
    if (res.status === 200) return res.data
    if (attempt >= MAX_TRIES || !(res.status === 0 || res.status === 429 || res.status >= 500)) {
      stats.failures++
      return JSON.stringify({ jsonrpc: '2.0', id: single.id, error: { code: -32603, message: `upstream ${res.status}: ${res.data.slice(0, 200)}` } })
    }
    stats.retries++
    await sleep(res.retryAfter ? res.retryAfter * 1000 : Math.min(250 * 2 ** (attempt - 1), 15000))
  }
}

async function handle(single) {
  stats.requests++
  if (REFUSED.has(single.method)) {
    stats.refused++
    return { jsonrpc: '2.0', id: single.id, error: { code: -32601, message: `${single.method} refused by the read-only fork proxy` } }
  }
  const key = cacheable(single) ? JSON.stringify([single.method, single.params]) : null
  if (key && cache.has(key)) {
    stats.cacheHits++
    return { jsonrpc: '2.0', id: single.id, result: cache.get(key) }
  }
  const out = JSON.parse(await forward(single))
  // Errors are never cached: a missing trie node means the block left the RPC's state window, and the caller forks afresh.
  if (key && out && out.error === undefined && 'result' in out) cache.set(key, out.result)
  return { ...out, id: single.id }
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
  .listen(PORT, '127.0.0.1', () => console.log(`fork RPC proxy on http://127.0.0.1:${PORT} -> ${UPSTREAM.protocol}//${UPSTREAM.host}`))

setInterval(() => console.log(`[proxy] ${new Date().toISOString()} ${JSON.stringify({ ...stats, cached: cache.size })}`), 30_000).unref()
