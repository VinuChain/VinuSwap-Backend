// Read-only: the Payback refund evidence for spec F4/F5 (receipt feeRefund, sender stake and quota).
const path=require('path');const {ethers}=require(path.join(process.argv[2]||process.cwd(),'node_modules','ethers'));
const p=new ethers.providers.JsonRpcProvider('https://rpc.vinuchain.org');
const TXS={full:'0x0cc7fefebf7a310768a5256f5f8239ff30e7047489b3202032f855d43fb9357b',partial:'0x5716c631381988fb0fe21742e14aa82bd4c58ce4a671ac2621027550429ef662',reverted:'0x53ac3249f61856b2b980813592bd299c9e04db50f0ba8e479a9ac4b5f8c78427',zero:'0x79b3188d720c1bd3320b1436246bf529f1f365ee7204812d45e943b3c9beea1c'};
(async()=>{
 const bn=await p.getBlockNumber(); console.log('head block',bn);
 const q=new ethers.Contract('0x5D989A2d65d049e2198D91d8ddc31C918f2544AB',['function getStake(address) view returns (uint256)','function minStake() view returns (uint256)'],p);
 const fails=[];
 for (const [k,h] of Object.entries(TXS)) {
  const r=await p.send('eth_getTransactionReceipt',[h]);
  const fee=BigInt(r.gasUsed)*BigInt(r.effectiveGasPrice); if(r.feeRefund===undefined||r.feeRefund===null){fails.push(k+' (feeRefund field missing)');continue;} const fr=BigInt(r.feeRefund);
  // Classes, plus the exact amounts F5 states (receipts are immutable).
  const good={full:fr===fee&&fee===5611968870400000n,partial:fee===5529920244960000n&&fr===2704849262320000n,reverted:r.status==='0x0'&&fr>0n&&fr<fee,zero:fr===0n&&r.status==='0x1'}[k]; if(!good) fails.push(k);
  const stake=await q.getStake(r.from), quota=BigInt(await p.send('vc_getPaybackBalance',[r.from,'latest']));
  console.log(k.padEnd(8),h,'block',parseInt(r.blockNumber,16),'from',r.from,'to',r.to,'status',r.status,'fee',fee.toString(),'feeRefund',BigInt(r.feeRefund).toString(),'| sender stake now',ethers.utils.formatEther(stake),'VC, quota now',quota.toString());
  if(k==='zero'&&!(stake.isZero()&&quota===0n)) fails.push('zero (sender has stake or quota now)');
  if(k==='full'&&stake.isZero()) fails.push('full (sender has no stake now)');
 }
 const rules=await p.send('vc_getRules',['latest']); console.log('QuotaCacheAddress',rules.Economy.QuotaCacheAddress,'MinGasPrice',rules.Economy.MinGasPrice,'minStake',(await q.minStake()).toString());
 if(fails.length){console.error('FAILED: unexpected refund class for',fails);process.exit(1);} console.log('OK: full, partial, reverted-tx and zero refunds as stated');
})().catch(e=>{console.error(e);process.exit(1)});
