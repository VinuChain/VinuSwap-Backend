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
 for (const [k,a] of Object.entries({'MultiSendCallOnly v1.4.1':'0x9641d764fc13c8B624c04430C7356C1C7C8102e2','MultiSend v1.4.1':'0x38869bf66a61cF6bDB996A6aE40D5853Fd43B526','SafeProxyFactory v1.4.1':'0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67','Safe singleton v1.4.1':'0x41675C099F32341bf84BFc5382aF534df5C7461a','SafeL2 singleton v1.4.1':'0x29fcB43b46531BcA003ddC8FCB67FFE91900C762'})) console.log(k,a,'codeSize',(await p.getCode(a,bn)).length/2-1);
 const masterCopySlot=await p.getStorageAt('0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a',0,bn); console.log('VinuSafe slot0 (singleton)',masterCopySlot);
})();
