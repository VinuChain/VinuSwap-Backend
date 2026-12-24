// F11: gas of the 40 most recent SwapRouter 0x48f4…13Ad transactions as of 2026-12-24 (blocks 15622276–15715065),
// pinned by hash. Decodes each transaction's hop count from its calldata (multicall → exactInputSingle = 1 hop,
// exactInput = path hops), reads the receipt, and prints gas ranges for successful single-hop and multi-hop swaps.
// Exits 1 if a receipt is missing, a call cannot be decoded, or any count, range or block bound differs from F11.
const path = require('path'); const repo = process.argv[2] || process.cwd();
const { ethers } = require(path.join(repo, 'node_modules', 'ethers'));
const p = new ethers.providers.JsonRpcProvider('https://rpc.vinuchain.org');
const ROUTER = '0x48f450475a8b501A7480C1Fd02935a7327F713Ad';
const HASHES = [
  '0x79b3188d720c1bd3320b1436246bf529f1f365ee7204812d45e943b3c9beea1c',
  '0x1ee5794124f397a407a45c2a4ddfd56cc941d02b478b9027844c3491eab6c9b5',
  '0x8fd0edfb6fc15e9d160c97a1f1e1fcf8e77ccc9ef7eb2941778fef2864cda808',
  '0x13eec346685f0326e3f92b3a21b921230e498af3b1ffb9f96d4b8195158f8d5c',
  '0x7b40a67f78855765a997d353db6a6d8c3a93da61b8db8e46a29ce98874dba4de',
  '0xd6d1cc87f431aeb90f906ec7c77f4d239fc31fe59d60a48acc174e83218be64c',
  '0x00045484055c1f5b00cd48eb5b66251a504cb0b677109bdc931cfdf6b99a2e6c',
  '0xd314aad97cbdbf6677234ea98313cf72fd7d0616c903992452e5811c41648a9f',
  '0x312da6a301a63eeb58c9286ec85bedce6eddfbb2952b06c0ba5df18f80648e05',
  '0x0cc7fefebf7a310768a5256f5f8239ff30e7047489b3202032f855d43fb9357b',
  '0xb246293f5bd36d500319a1128df99f4db79c74ff0f2af1aabce0386986b3822e',
  '0xc09f76bd8166e37ee1a474e27da0f13dedd8bb4e2d6f3b05f5744a511fc894de',
  '0x9eefacbd09be8b8999ceca40bfb5c259376ed363d61ac5d56f116948db27bd81',
  '0x28526022130a9269b7315b8c17cbaa55470e73583c5cb235fbb9948ec22fc3ec',
  '0x6479750e0d4e2792b6da02989f4fed92026cd3ab2fab11e014a2b55e4946bc93',
  '0x08ce4ab037c23363c1199b4b1635011e70050ecea7cfbff8e5c68440915f78f7',
  '0x8daf8959678bfd55860059deaa406facddfb06db6ae8915b1634c04ec41eb338',
  '0x31e63a89fcf7fa7c40a7180c4c50145de3e2d449fe3ceb252d739a9722da9aa9',
  '0x12de23fea64f6e4f7b81bdc8ce18e4461ad2f51a2ac7cd7ab7e61e7ff0073c9b',
  '0x7398cb37861fe19899db4b6e8a56ba9781cba95e20ce38f1b3a972a125d25a69',
  '0x17b4718288a6ab27edf72911777720759ed4bf51fe9126d5ae47f21cdc37a1fa',
  '0x5716c631381988fb0fe21742e14aa82bd4c58ce4a671ac2621027550429ef662',
  '0x53ac3249f61856b2b980813592bd299c9e04db50f0ba8e479a9ac4b5f8c78427',
  '0xce402fd4b53502b2127afb77378b13c0986a2ff988da395991d80f5e94c2bc11',
  '0xfdb58b118472a35eed054ec1ad7b5116e2e1013e2b22014f08dd1f05a630e077',
  '0x93e5a40bcfb57e90c10be7b456e30df3d7cf57097b1450d580a8ffa40e8cf70e',
  '0x90d38375843cb67ccacda5afe2e5f1e2d93d642934b0d82ce5c6016a79e09b09',
  '0x44b2bcb6f3cb7fdd82d42e9795f92eb8893582dba5605793169f649d4b53e037',
  '0xe77fcecb1bb1d3beb25fafb43c53b893a2b8a12f0841f3c173673e21d4c7895d',
  '0x2d0a3f824f022ea3d73976fec47c77a35f719284772e21c7cfc8c585e14a2a29',
  '0x3f52aaacd8a164b7df32f894bfb23101fab76bd02ca000293f0095cb80f61276',
  '0x4a9eb0270e3dbc952ce2a837074f5ad23176f145fc94947812b5087271b691ba',
  '0xc3e24fdd87a425f33eb156cbdb207acc79cbf72899ddeb8fded66730c7e6850c',
  '0x9f2eaff88613658d62a645fe9f2230b621fe24fb9fd6a142620ba2fa908ab9a2',
  '0x94dc9865fd131d43b4ed636392f81e914ebcf80e24a6f355c77a2ba1b8d5b32e',
  '0xa55afe08b525840913d428bbd71ff0273e6bb5d75d8484b0800db467dc556e12',
  '0x29e99da2d050164238fc1f9647843d6d367f730db61138f30c0ae5bba792b02e',
  '0xf37596a3842ccdb9d31c267e8d9658f85051063e41ff546142bc4a0942d68d89',
  '0xbef4038e4f48c83a3d06ef9ac27fde3aa699a8b754f225dfd85bde48226af623',
  '0xe7e20875bd74ca61e522cc5fb489a03cf4d0f2104d73df8accbf12744678bf65',
];
const I = new ethers.utils.Interface([
  'function multicall(bytes[] data) payable returns (bytes[])',
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 deadline,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256)',
  'function exactInput((bytes path,address recipient,uint256 deadline,uint256 amountIn,uint256 amountOutMinimum)) payable returns (uint256)',
  'function exactOutputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 deadline,uint256 amountOut,uint256 amountInMaximum,uint160 sqrtPriceLimitX96)) payable returns (uint256)',
  'function exactOutput((bytes path,address recipient,uint256 deadline,uint256 amountOut,uint256 amountInMaximum)) payable returns (uint256)',
  'function unwrapWETH9(uint256,address) payable', 'function refundETH() payable', 'function sweepToken(address,uint256,address) payable',
]);
function hops(data) {
  const d = I.parseTransaction({ data });
  if (d.name === 'multicall') return d.args.data.map(hops).reduce((a, b) => a + b, 0);
  if (d.name === 'exactInputSingle' || d.name === 'exactOutputSingle') return 1;
  if (d.name === 'exactInput' || d.name === 'exactOutput') return (ethers.utils.hexDataLength(d.args[0].path) - 20) / 23;
  return 0;
}
(async () => {
  let bad = 0; const byHops = { 1: [], 2: [], 3: [] }; let reverted = 0; let minB = Infinity, maxB = 0;
  for (const h of HASHES) {
    const [tx, r] = await Promise.all([p.getTransaction(h), p.getTransactionReceipt(h)]);
    if (!tx || !r || ethers.utils.getAddress(tx.to) !== ROUTER) { console.error('FAIL: missing or not a router tx', h); bad++; continue; }
    let n; try { n = hops(tx.data); } catch (e) { console.error('FAIL: undecodable', h); bad++; continue; }
    const g = r.gasUsed.toNumber(); minB = Math.min(minB, r.blockNumber); maxB = Math.max(maxB, r.blockNumber);
    console.log(r.blockNumber, h, `status=${r.status}`, `hops=${n}`, `gasUsed=${g}`);
    if (r.status !== 1) { reverted++; continue; }
    if (!byHops[n]) { console.error('FAIL: unexpected hop count', n, h); bad++; continue; }
    byHops[n].push(g);
  }
  const rng = (a) => ({ n: a.length, min: Math.min(...a), max: Math.max(...a) });
  const got = { blocks: [minB, maxB], reverted, h1: rng(byHops[1]), h2: rng(byHops[2]), h3: rng(byHops[3]) };
  console.log(JSON.stringify(got));
  console.log('eth_gasPrice (informational)', (await p.getGasPrice()).toString());
  // The values F11 states. Receipts are immutable, so these must match exactly.
  const want = { blocks: [15622276, 15715065], reverted: 5, h1: { n: 25, min: 133951, max: 154098 }, h2: { n: 8, min: 218074, max: 233863 }, h3: { n: 2, min: 305209, max: 309838 } };
  if (HASHES.length !== 40) { console.error('FAIL: expected 40 pinned hashes'); bad++; }
  if (JSON.stringify(got) !== JSON.stringify(want)) { console.error('FAIL: differs from F11', JSON.stringify(want)); bad++; }
  if (bad) process.exit(1); console.log('OK');
})().catch((e) => { console.error(e); process.exit(1); });
