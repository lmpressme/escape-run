'use strict';
// Complete in-memory test of the embedded vault and launch route. No browser,
// real credentials, room service, folders or external dependencies.
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {webcrypto}=require('node:crypto');
const html=fs.readFileSync(path.join(__dirname,'../client/index.html'),'utf8');
const source=html.match(/^function hqVault\(\)\{[\s\S]*?^\}/m)[0];
const pin='test-pass-90123',flag='escape.hq.autologin.v1',profile='escape.hq.v1.';
function device(){
  const data=new Map(),dbs=new Map(),held=new Set();
  const cfg={denied:false,blocked:false,locks:true,intercept:null};
  const localStorage={
    get length(){return data.size},key:i=>[...data.keys()][i],removeItem:k=>data.delete(k),
    setItem:(k,s)=>data.set(k,s),getItem:k=>data.get(k)??null
  };
  const locks={async request(key,opts,callback){
    assert.equal(opts.ifAvailable,true);assert.equal(opts.mode,'exclusive');
    if(held.has(key))return callback(null);
    held.add(key);
    try{return await callback({name:key})}finally{held.delete(key)}
  }};
  const indexedDB={open(name){
    if(cfg.denied)throw Error('Unavailable');
    const fresh=!dbs.has(name),data=fresh?new Map():dbs.get(name);
    dbs.set(name,data);
    const req={result:{close(){},createObjectStore(){},transaction(){
      const tx={objectStore:()=>({
        get(k){
          const q={result:structuredClone(data.get(k))};
          queueMicrotask(()=>{q.onsuccess?.();cfg.intercept?.()});
          return q;
        },
        put(v,k){data.set(k,structuredClone(v));return {}},
        delete(k){data.delete(k);return {}}
      })};
      queueMicrotask(()=>queueMicrotask(()=>tx.oncomplete?.()));
      return tx;
    }}};
    queueMicrotask(()=>{
      if(cfg.blocked)return req.onblocked();
      if(fresh)req.onupgradeneeded?.();
      req.onsuccess();
    });
    return req;
  }};
  const tab=()=>vm.runInNewContext(source+'\nhqVault()',{
    crypto:webcrypto,TextEncoder,TextDecoder,btoa,atob,Uint8Array,indexedDB,localStorage,
    setTimeout,clearTimeout,navigator:cfg.locks?{locks}:{}
  });
  return {tab,held,data,cfg,entry:()=>dbs.get('escape-hq-device')?.get('last')};
}
test('Remember | explicit opt-in, non-exportable key only, latest encrypted data and tab exclusion',async()=>{
 const d=device(),first=d.tab(),other=d.tab();
 const p=await first.create('Первый',pin);
 assert.equal(await other.resume(),null);
 assert.equal(d.entry(),undefined);
 assert.equal(await first.remember('on'),true);
 assert.equal(d.entry(),undefined);
 assert.equal(await first.remember(true),true);
 const record=d.entry();
 assert.deepEqual(Object.keys(record).sort(),['aes','id','salt','token']);
 assert.equal(record.id,p.id);
 assert.equal(record.aes.extractable,false);
 await assert.rejects(webcrypto.subtle.exportKey('raw',record.aes));
 p.xp=225;p.mine.push({id:'a',title:'synthetic private note',done:false});
 await first.save();
 const output=JSON.stringify([[...d.data],record]);
 for(const secret of [pin,p.key,'synthetic private note'])assert.ok(!output.includes(secret));
 assert.equal(await other.resume(),null);
 assert.equal(d.held.size,1);
 await other.close(false);
 assert.equal(d.entry().token,record.token);
 await first.close(false);
 const recovered=await other.resume();
 assert.equal(recovered.xp,225);assert.equal(recovered.mine[0].title,p.mine[0].title);
 recovered.xp+=50;await other.save();await other.close();
 assert.equal(d.entry(),undefined);assert.equal(d.data.has(flag),false);
 assert.equal(await first.resume(),null);
 assert.equal((await first.open(p.id,pin)).xp,275);
});
test('Remember | changing accounts, unchecked login, erasing profile and preserving the chosen duplicate',async()=>{
 const d=device(),v=d.tab();
 const old=await v.create('Саша',pin);await v.remember(true);await v.close(false);
 const next=await v.create('Саша',pin);await v.remember(true);await v.close(false);
 assert.equal(d.entry().id,next.id);
 assert.equal(await v.eraseDuplicates(next.id,[old.id]),1);
 assert.equal(d.entry().id,next.id);
 const auto=await v.resume();assert.equal(auto.id,next.id);
 await v.remember(false);await v.close(false);assert.equal(await v.resume(),null);
 const p=await v.open(next.id,pin);
 await v.remember(true);
 await v.erase(p,'УДАЛИТЬ',null,()=>true);
 assert.equal(d.data.has(profile+p.id),false);
 assert.equal(d.entry(),undefined);assert.equal(d.data.has(flag),false);
 assert.equal(await d.tab().resume(),null);assert.equal(d.held.size,0);
});
test('Remember | missing Web Locks, blocked IndexedDB, cancelled startup and stale profile never open a session',async()=>{
 const d=device(),v=d.tab(),p=await v.create('Синтетика',pin);
 d.cfg.denied=true;assert.equal(await v.remember(true),false);
 d.cfg.denied=false;assert.equal(await v.remember(true),true);await v.close(false);
 d.cfg.locks=false;assert.equal(await d.tab().resume(),null);
 d.cfg.locks=true;d.cfg.blocked=true;assert.equal(await d.tab().resume(),null);
 d.cfg.blocked=false;d.cfg.denied=true;assert.equal(await d.tab().resume(),null);
 d.cfg.denied=false;
 const key=profile+p.id,stored=d.data.get(key),record=d.entry();
 d.data.delete(key);assert.equal(await v.resume(),null);
 d.data.set(key,'{invalid');assert.equal(await v.resume(),null);
 d.data.set(key,stored);
 const oldSalt=record.salt;
 record.salt='x';assert.equal(await v.resume(),null);record.salt=oldSalt;
 const real=record.aes;
 record.aes=await webcrypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
 assert.equal(await v.resume(),null);record.aes=real;
 let allow=true;
 d.cfg.intercept=()=>{allow=false};
 assert.equal(await v.resume(()=>allow),null);
 d.cfg.intercept=null;assert.equal(d.held.size,0);
 assert.equal((await v.resume()).id,p.id);
 d.cfg.denied=true;await v.close();d.cfg.denied=false;
 assert.equal(d.data.has(flag),false);assert.equal(await v.resume(),null);
 assert.equal((await v.open(p.id,pin)).id,p.id);
});
test('Remember | deep links preserve their intent and an active menu or guest game is not interrupted',async()=>{
 const start=html.indexOf('   if(/^[a-f0-9]{8}$/.test(link))guestCode=link;');
 const route=html.slice(start,html.indexOf("\n }\n sheet.addEventListener('change'",start));
 assert(start>0&&route.includes('vault.resume(untouched)'));
 async function boot(search,resumed=true,interrupt=false){
   const events=[];
   const ctx={p:null,loading:false,active:false,inMatch:false,directGame:false,page:'',prefs:{open:false},
     state:'menu',guestMode:'hq',home:{classList:{contains:k=>k==='show'}},guestCode:'',quick:false,
     link:new URLSearchParams(search).get('hq')||'',location:{search},URLSearchParams,
     vault:{async resume(ok){if(interrupt)ctx.state='playing';return resumed&&ok()?{id:'fake'}:null}},
     signedIn(){events.push(ctx.quick?'office':ctx.guestCode||'lobby')},enter(q){events.push(q?'login-office':'login')},
     setTimeout(fn){return fn()}
   };
   await vm.runInNewContext(route,ctx);return events;
 }
 assert.deepEqual(await boot(''),['lobby']);
 assert.deepEqual(await boot('?open=office'),['office']);
 assert.deepEqual(await boot('?hq=1122aaff&open=office'),['1122aaff']);
 assert.deepEqual(await boot('?hq=1122aaff',false),['login']);
 assert.deepEqual(await boot('?open=office',false),['login-office']);
 assert.deepEqual(await boot('',false),[]);
 assert.deepEqual(await boot('?open=office',true,true),[]);
});
