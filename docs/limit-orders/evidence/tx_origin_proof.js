// Read-only proof (eth_call + state override, nothing is sent): which address does each live fee manager key the discount on?
const path=require('path');const {ethers}=require(path.join(process.argv[2]||process.cwd(),'node_modules','ethers'));
const p=new ethers.providers.JsonRpcProvider('https://rpc.vinuchain.org');
const TD='0x58818859dD0179498c530f549270F40fEB48579E', ND='0xb96178F0517A4E2268B85a76ccFeA7E8382Ca1be', OFM='0xA15770c5692646667c195446996e1fE9D210374c';
const WHALE='0xeC78bC29E9CFe99802a2620F973D3C966CbB63C4', NOBODY='0x0000000000000000000000000000000000000001';
const FWD='0x00000000000000000000000000000000000f0fd0'; // fake address that only exists inside the eth_call override
const VINU='0x00c1E515EA9579856304198EFb15f525A0bb50f6';
const iface=new ethers.utils.Interface(['function computeFee(uint24) view returns (uint24)','function computeFeeFor(uint24,address) view returns (uint24)','function balanceOf(address) view returns (uint256)']);
const sel=iface.getSighash('computeFee');
function fwdCode(target, fee){ // runtime: mstore(0, sel<<224); mstore(4, fee); staticcall(gas, target, 0, 0x24, 0, 0x20); pop; return(0,0x20)
  const feeHex=fee.toString(16).padStart(4,'0');
  return '0x63'+sel.slice(2)+'60e01b600052'+'61'+feeHex+'600452'+'6020600060246000'+'73'+target.slice(2).toLowerCase()+'5afa50'+'60206000f3'; }
(async()=>{
  const bn=await p.getBlockNumber(); const tag=ethers.utils.hexValue(bn); console.log('block',bn);
  const bal=async a=>ethers.BigNumber.from(await p.call({to:VINU,data:iface.encodeFunctionData('balanceOf',[a])},bn));
  console.log('VINU.balanceOf(WHALE) =', ethers.utils.formatUnits(await bal(WHALE),18));
  console.log('VINU.balanceOf(FWD)   =', ethers.utils.formatUnits(await bal(FWD),18));
  const dec=r=>ethers.BigNumber.from(r).toString(); const results={};
  for (const [name,mgr,fee] of [['TieredDiscount 0x5881 (legacy pools)',TD,2500],['NoDiscount 0xb961 (OFM default, current pools)',ND,3000]]) {
    const ov={[FWD]:{code:fwdCode(mgr,fee)}};
    for (const [oname,origin] of [['WHALE',WHALE],['NOBODY',NOBODY]]) {
      const r=await p.send('eth_call',[{from:origin,to:FWD,data:'0x'},tag,ov]); console.log(`${name}: computeFee(${fee}) via contract FWD, tx.origin=${oname} ->`, dec(r));
      results[`${mgr}:${oname}`]=dec(r);
    }
  }
  console.log('TieredDiscount.computeFeeFor(2500, FWD)   =', dec(await p.call({to:TD,data:iface.encodeFunctionData('computeFeeFor',[2500,FWD])},bn)));
  console.log('TieredDiscount.computeFeeFor(2500, WHALE) =', dec(await p.call({to:TD,data:iface.encodeFunctionData('computeFeeFor',[2500,WHALE])},bn)));
  // OFM as called by a current pool, with the whale as tx.origin
  console.log('OFM.computeFee(3000) msg.sender=pool USDT/WVC, tx.origin=pool =', dec(await p.call({from:'0x2f50d5E141A5B9F148187008DE4795A4Be407112',to:OFM,data:iface.encodeFunctionData('computeFee',[3000])},bn)));
  const expect={[`${TD}:WHALE`]:'625',[`${TD}:NOBODY`]:'2500',[`${ND}:WHALE`]:'3000',[`${ND}:NOBODY`]:'3000'};
  const bad=Object.entries(expect).filter(([k,v])=>results[k]!==v);
  if(bad.length){console.error('FAILED: unexpected results',JSON.stringify(bad.map(([k,v])=>[k,results[k],'expected',v])));process.exit(1);}
  console.log('OK: discount follows tx.origin on TieredDiscount; NoDiscount ignores it');
})().catch(e=>{console.error(e);process.exit(1)});
