import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
const script=fs.readFileSync('usb-prototype/transfer.html','utf8').split('<script>')[1].split('</script>')[0];
const elements={};
const ctx=vm.createContext({document:{getElementById:id=>elements[id]??={files:[],textContent:''}},
  navigator:{},window:{isSecureContext:true},TextEncoder,performance, setTimeout,clearTimeout,console});
vm.runInContext(script,ctx);
const frames=[];
ctx.record=(data)=>frames.push(Buffer.from(data));
ctx.file=new File([Uint8Array.from({length:35001},(_,i)=>i%251)],'Песня.flac');
await vm.runInContext('(async()=>{exchange=async p=>{record(p);const [m,op,pos,n]=new Uint32Array(p.buffer);return new DataView(new Uint32Array([m,0,op===3?pos+n:op===4?pos:0,op]).buffer)};await command(1); await upload(file)})()',ctx);
assert.equal(frames.length,6);
assert.equal(vm.runInContext('(~crcUpdate(-1,new TextEncoder().encode("123456789")))>>>0',ctx),0xcbf43926);
fs.writeFileSync('build/usb-proto/frames',Buffer.concat(frames));
console.log('browser frames, upload and CRC OK');
