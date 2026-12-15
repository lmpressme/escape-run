'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {webcrypto}=require('node:crypto'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const read=f=>fs.readFileSync(path.join(__dirname,f),'utf8');
const source=fs.existsSync(path.join(__dirname,'../client/index.html'))?
  read('../client/index.html').match(/^function hqVault\(\)\{[\s\S]*?^\}/m)[0]:
  read('../hq/vault.js').replace('session.before=serialized;','session.before=serialized;await mirror(session.id,box);')
    .replace('  return {list,open',read('backup.js')+'\n  return {chooseFolder,restoreFolder,forgetFolder,folderStatus,list,open');
const pin='vault000',plain=x=>JSON.parse(JSON.stringify(x));
function environment(){
 const files=new Map(),data=new Map(),state={dir:null,idb:true,picker:true,dbFail:false};
 const localStorage={get length(){return data.size},key:i=>Array.from(data.keys())[i],getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v)};
 const indexedDB={open(){
  const req={result:{close(){},transaction(){
   const tx={objectStore:()=>({get:k=>({result:files.get(k)}),put:(dir,k)=>{if(!state.dbFail)files.set(k,dir);return {}},
     delete:k=>{if(!state.dbFail)files.delete(k);return {}}})};
   queueMicrotask(()=>state.dbFail?tx.onabort():tx.oncomplete());return tx;
  }}};queueMicrotask(()=>req.onsuccess());return req;
 }};
 function device(){
   const ctx={localStorage,crypto:webcrypto,TextEncoder,TextDecoder,Uint8Array,btoa,atob};
   if(state.idb)ctx.indexedDB=indexedDB;
   if(state.picker)ctx.showDirectoryPicker=async opts=>{
     assert.equal(opts.mode,'readwrite');
     if(!state.dir)throw new DOMException('','AbortError');
     return state.dir;
   };
   return vm.runInNewContext(source+'\nhqVault()',ctx);
 }
 return {state,files,device,data};
}
function folder(name='Backup'){
 const state={name,permission:'granted',requests:0,writes:0,aborts:0,files:new Map(),tick:0};
 state.set=(filename,text)=>{state.tick++;state.files.set(filename,text)};
 state.queryPermission=async()=>state.permission;
 state.requestPermission=async()=>{state.requests++;return state.permission};
 state.getFileHandle=async(filename,opts)=>{
   assert.match(filename,/^Escape-HQ-[a-f0-9]{12}\.json$/);assert.equal(opts.create,true);
   return {async getFile(){return new File([state.files.get(filename)||''],filename,{type:'application/json',lastModified:state.tick})},
     async createWritable(){
       if(state.error)throw Error('full');
       let pending;
       return {async write(text){pending=text;if(state.hook)await state.hook()},
         async close(){state.set(filename,pending);state.writes++},async abort(){state.aborts++}};
     }};
 };
 return state;
}
const file=id=>'Escape-HQ-'+id+'.json';

test('Club | folder copy is portable, encrypted and kept current across sign-ins',async()=>{
 const {state,files,device}=environment(),d=state.dir=folder();
 const v=device(),p=await v.create('ИмяИгрока',pin);
 assert.equal(d.writes,0);assert.equal(await v.chooseFolder(p.id),true);
 assert.equal(d.writes,1);assert.match(v.folderStatus(p.id),/Backup/);
 assert.equal(files.get(p.id),d);
 p.mine.push({id:'task-1',title:'ТестЗадачи',done:false});
 await v.save();await v.close();
 const text=d.files.get(file(p.id));
 assert.deepEqual(Object.keys(JSON.parse(text)).sort(),['cipher','iv','salt','v']);
 for(const secret of ['ИмяИгрока',p.key,'ТестЗадачи',pin])assert.ok(!text.includes(secret));
 const q=await environment().device().importFile(new File([text],file(p.id)),pin);
 assert.deepEqual(plain(q),plain(p));
 const w=device(),restored=await w.open(p.id,pin);assert.equal(await w.restoreFolder(p.id),true);
 restored.xp+=5;await w.save();assert.equal(d.writes,3);
 assert.notEqual(d.files.get(file(p.id)),text);
 const latest=d.files.get(file(p.id));assert.equal(await w.forgetFolder(p.id),true);
 await w.save();assert.equal(files.has(p.id),false);assert.equal(d.files.get(file(p.id)),latest);
 const next=device();await next.open(p.id,pin);assert.equal(await next.restoreFolder(p.id),false);
});

test('Club | folders are per profile, permissions are never requested silently',async()=>{
 const {state,device}=environment(),a=state.dir=folder('A'),v=device();
 const p=await v.create('Один',pin);await v.chooseFolder(p.id);await v.close();
 const q=await v.create('Два',pin);assert.equal(await v.restoreFolder(q.id),false);
 const b=state.dir=folder('B');await v.chooseFolder(q.id);await v.save();await v.close();
 assert.deepEqual([...a.files.keys()],[file(p.id)]);assert.deepEqual([...b.files.keys()],[file(q.id)]);
 a.permission='prompt';await v.open(p.id,pin);
 assert.equal(await v.restoreFolder(p.id),false);await v.save();
 assert.equal(a.requests,0);assert.equal(a.writes,1);
 assert.equal(await v.chooseFolder(q.id),false);
 state.dir=null;assert.equal(await v.chooseFolder(p.id),false);
 state.dir=a;a.permission='granted';assert.equal(await v.restoreFolder(p.id),true);
 a.permission='denied';await v.save();assert.equal(a.requests,0);assert.equal(a.writes,1);
});

test('Club | cancelled picker, unsupported browser, unavailable IDB and disk errors keep local saves usable',async()=>{
 const {state,device}=environment();state.picker=false;
 const v=device(),p=await v.create('Один',pin);
 assert.equal(await v.chooseFolder(p.id),false);assert.equal(await v.restoreFolder(p.id),false);await v.save();
 state.picker=true;state.idb=false;
 const w=device(),q=await w.open(p.id,pin);
 assert.equal(await w.chooseFolder(q.id),false);
 const d=state.dir=folder();
 assert.equal(await w.chooseFolder(q.id),true);assert.match(w.folderStatus(q.id),/вкладки/);
 d.error=true;q.xp=17;await w.save();
 assert.equal((await device().open(p.id,pin)).xp,17);assert.equal(d.writes,1);
 d.error=false;await w.save();assert.equal(d.writes,2);
 await w.forgetFolder(q.id);await w.save();assert.equal(d.writes,2);
});

test('Club | leave unrelated files and concurrent disk edits untouched',async()=>{
 const {state,device}=environment(),v=device(),p=await v.create('Анна',pin);
 const d=state.dir=folder(),name=file(p.id);
 d.set(name,'unrelated');
 assert.equal(await v.chooseFolder(p.id),false);assert.equal(d.files.get(name),'unrelated');
 const fresh=state.dir=folder('Other');await v.chooseFolder(p.id);
 fresh.hook=()=>fresh.set(name,'new content');
 await v.save();assert.equal(fresh.aborts,1);assert.equal(fresh.files.get(name),'new content');
 await v.save();assert.equal(fresh.writes,1);
});
