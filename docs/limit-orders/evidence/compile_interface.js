const path=require('path'),fs=require('fs');const repo=process.argv[2]||process.cwd();
const solc=require(path.join(repo,'node_modules','solc'));
const src=fs.readFileSync(path.join(repo,'docs','limit-orders','ILimitOrderSettlement.sol'),'utf8');
const input={language:'Solidity',sources:{'ILimitOrderSettlement.sol':{content:src}},settings:{evmVersion:'shanghai',outputSelection:{'*':{'*':['abi']}}}};
const out=JSON.parse(solc.compile(JSON.stringify(input)));
const errs=(out.errors||[]);errs.forEach(e=>console.log(e.severity,e.formattedMessage));
if(errs.some(e=>e.severity==='error')){console.error('FAILED: compile errors');process.exit(1);}
const C=out.contracts["ILimitOrderSettlement.sol"];const abi=[...C.ILimitOrderSettlement.abi,...C.ILimitOrderSettlementAdmin.abi];
console.log('solc',solc.version(),'| errors:',errs.filter(e=>e.severity==='error').length,'| warnings:',errs.filter(e=>e.severity==='warning').length);
const {ethers}=require(path.join(repo,'node_modules','ethers'));const i=new ethers.utils.Interface(abi);
console.log('functions:',Object.keys(i.functions).length,'events:',Object.keys(i.events).length,'errors:',Object.keys(i.errors).length,'receive:',abi.some(x=>x.type==='receive'));
if(!abi.some(x=>x.type==='receive'&&x.stateMutability==='payable')){console.error('FAILED: receive() missing from the ABI');process.exit(1);}
for (const f of Object.values(i.functions)) console.log('  ',i.getSighash(f),f.format());
for (const e of Object.values(i.events)) console.log('  ',i.getEventTopic(e).slice(0,10),e.format());
