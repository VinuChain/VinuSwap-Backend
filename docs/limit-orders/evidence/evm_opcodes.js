const path=require('path');const {ethers}=require(path.join(process.argv[2]||process.cwd(),'node_modules','ethers'));
const p=new ethers.providers.JsonRpcProvider('https://rpc.vinuchain.org');
(async()=>{
 const bn=await p.getBlockNumber(); console.log('block',bn);
 // init code snippets executed via eth_call with no `to` (contract creation simulation)
 const tests={
  'PUSH0 (Shanghai) 5f5ff3':'0x5f5ff3',
  'TSTORE/TLOAD (Cancun) 6001600a5d600a5c5f52 6020 5f f3':'0x6001600a5d600a5c5f5260205ff3',
  'MCOPY (Cancun) 60205f5f5e 5f5ff3':'0x60205f5f5e5f5ff3',
  'BLOBBASEFEE (Cancun) 4a5f52 60205ff3':'0x4a5f5260205ff3',
  'control: 60006000f3 (paris)':'0x60006000f3',
 };
 const res={}; for(const [k,d] of Object.entries(tests)){ try{ const r=await p.send('eth_call',[{data:d},ethers.utils.hexValue(bn)]); res[k]={ok:true,r}; console.log(k,'-> OK',r);}catch(e){const msg=(e.error&&e.error.message)||e.message; res[k]={ok:false,msg}; console.log(k,'-> ERROR',msg.slice(0,120));}}
 const bad=[];
 for (const [k,v] of Object.entries(res)) {
   if (k.startsWith('BLOBBASEFEE')) { if (v.ok || !/invalid opcode: opcode 0x4a not defined/.test(v.msg)) bad.push(k+' (expected invalid-opcode 0x4a error)'); }
   else if (!v.ok) bad.push(k+' (expected success)');
   else if (k.startsWith('TSTORE') && BigInt(v.r)!==1n) bad.push(k+' (expected TLOAD to return 1)');
 }
 if(bad.length){console.error('FAILED:',bad); process.exitCode=1;} else console.log('OK: PUSH0/TSTORE/MCOPY supported, BLOBBASEFEE rejected');
})();
