'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {EventEmitter,on,once}=require('node:events');
const {webcrypto,createHash,randomBytes}=require('node:crypto');
const {subtle}=webcrypto;
const {spawn}=require('node:child_process');
const WebSocketClient=require('ws');

// Exercise the published build, including the exact downloadable helper.
// All profiles, notes and keys below are synthetic and private to these tests.
const html=fs.readFileSync(path.join(__dirname,'../client/index.html'),'utf8');
const src=html.match(/^function hqVault\(\)\{[\s\S]*?^\}/m)?.[0];
const code=html.match(/^function hqMarkdown\(profileId\)\{[\s\S]*?^\}/m)?.[0];
const embedded=html.match(/un64\('([A-Za-z0-9+/=]{2000,})'\)/)?.[1];
assert.ok(src&&code&&embedded,'Missing embedded HQ profile, Markdown reader or daily note helper');
const source=Buffer.from(embedded,'base64').toString('utf8');
const bridge={exports:{}};
new Function('require','module',source)(require,bridge);
const {config,localDate,extract,connectFolder,seal,markData}=bridge.exports;

// Local profile, encryption, import and recovery
function device(storage=new Map()){
  let downloaded,fail=false;
  const on=()=>fail=true,off=()=>fail=false;
  const localStorage={
    get length(){return storage.size},
    key(i){return [...storage.keys()][i]},
    getItem(k){return storage.has(k)?storage.get(k):null},
    setItem(k,v){if(fail)throw Error('quota');storage.set(k,v)}
  };
  const URL={createObjectURL(blob){return blob},revokeObjectURL(){}};
  const document={
    body:{appendChild(){}},
    createElement(type){
      assert.equal(type,'a');
      return {click(){downloaded=new File([this.href],this.download,{type:this.href.type})},remove(){}};
    }
  };
  const ctx={crypto:webcrypto,btoa,atob,localStorage,URL,Blob,TextEncoder,TextDecoder,Uint8Array,document,setTimeout:fn=>fn()};
  return {v:vm.runInNewContext(src+'\nhqVault()',ctx),on,off,storage,file:()=>downloaded,
          serialized:()=>JSON.parse([...storage.values()][0])};
}
const plain=x=>JSON.parse(JSON.stringify(x));
const pin='01234567';
test('HQ | profile identity and mutable data round-trip; metadata and keys isolated',async()=>{
 const {v,storage,serialized}=device();
 assert.deepEqual(plain(v.list()),[]);
 await assert.rejects(v.create('Bob','1234'),/PIN/);
 await assert.rejects(v.create('<test>',pin),/имя/);
 const p=await v.create('Кофе',pin);
 assert.match(p.key,/^[a-f0-9]{64}$/);
 assert.equal(p.id,createHash('sha256').update(p.key).digest('hex').slice(0,12));
 assert.deepEqual(plain(v.list()),[{name:'Кофе',id:p.id}]);
 p.xp=160;p.look=2;p.clock={remaining:120};p.awards.work=1;
 p.friends.push({id:'000000000002',name:'Bob, private'});
 p.mine.push({id:'sec-1',title:'private marker',done:false});
 p.board.push({id:'0'.repeat(20),title:'board title',crew:[p.id],done:true,by:p.name});
 p.extra={details:[1,2]};const iv=serialized().iv;
 await v.save();assert.notEqual(serialized().iv,iv);
 const text=JSON.stringify([...storage]);
 for(const privateField of [p.key,'private marker','board title','Bob, private','details',pin])assert(!text.includes(privateField));
 await v.close();
 await assert.rejects(v.open(p.id,'wrong000'),/PIN/);
 const decoded=await v.open(p.id,pin);
 assert.deepEqual(plain(decoded),plain(p));
 await v.create('Друг',pin);
 assert.equal(v.list().length,2);
 assert.deepEqual(plain(await v.open(p.id,pin)),plain(p));
});
test('HQ | encrypted download and cross-browser import, existing profile protected',async()=>{
 const source=device(),other=device();
 const p=await source.v.create('HelloTest',pin);
 p.note='only private';p.xp=50;
 await source.v.backup();
 const f=source.file();
 const txt=await f.text();
 assert(!txt.includes('HelloTest'));assert(!txt.includes('only private'));assert(!txt.includes(p.key));
 await assert.rejects(other.v.importFile(f,'wrongpin'),/PIN/);
 assert.equal(other.v.list().length,0);
 const copy=await other.v.importFile(f,pin);
 assert.deepEqual(plain(copy),plain(p));
 copy.xp+=20;await other.v.save();
 await assert.rejects(other.v.importFile(f,pin),{code:'EXISTS'});
 await assert.rejects(other.v.importFile(f,pin,'yes'),{code:'EXISTS'});
 assert.equal((await other.v.open(p.id,pin)).xp,70);
 await other.v.importFile(f,pin,true);
 assert.equal((await other.v.open(p.id,pin)).xp,50);
 assert.notEqual(other.serialized().iv,JSON.parse(txt).iv);
});
test('HQ | wrong file, unsupported type, malformed ciphertext and unsafe data rejected',async()=>{
 const d=device(),p=await d.v.create('Test',pin);await d.v.backup();
 const auth=JSON.parse(await d.file().text());
 const check=data=>d.v.importFile(new File([data],'test.json'),pin,true);
 await assert.rejects(d.v.importFile(new File(['{}'],'malicious.html'),pin),/JSON/);
 await assert.rejects(d.v.importFile(new File(['{}'],'test.json',{type:'text/html'}),pin),/JSON/);
 await assert.rejects(d.v.importFile({name:'test.json',size:8e6,text:async()=>{throw Error('unexpected read')}},pin),/3 МБ/);
 await assert.rejects(check('{"__proto__":{"bad":true}}'),/Повреждён/);
 await assert.rejects(check('invalid'),/Повреждён/);
 auth.cipher=(auth.cipher[0]==='A'?'B':'A')+auth.cipher.slice(1);
 await assert.rejects(check(JSON.stringify(auth)),/PIN/);
 assert.equal((await d.v.open(p.id,pin)).name,'Test');
});
test('HQ | queue survives quota failure; backup works even if storage full; old tab cannot overwrite',async()=>{
 const d=device(),p=await d.v.create('Mira',pin);
 const old=device(d.storage),oldCopy=await old.v.open(p.id,pin);
 d.on();p.xp=912;
 await assert.rejects(d.v.save(),/записать/);
 await d.v.backup();
 assert.equal((await device().v.importFile(d.file(),pin)).xp,912);
 d.off();
 for(let i=0;i<5;i++){p.xp++;void d.v.save()}
 await d.v.close();
 oldCopy.xp=20;await assert.rejects(old.v.save(),{code:'STALE'});
 assert.equal((await d.v.open(p.id,pin)).xp,917);
});

// File System Access API, IndexedDB and manual download in a fake browser.
// Resolve browser objects lazily so each fixture can grant or revoke access.
const browser={crypto:webcrypto,URL:{},setTimeout:()=>0};
const proxy=key=>new Proxy({},{get:(_,prop)=>browser[key][prop]});
const hqMarkdown=new Function('globalThis','document','URL','indexedDB','setTimeout','crypto',
  code+'\nreturn hqMarkdown;')(browser,proxy('document'),browser.URL,proxy('indexedDB'),browser.setTimeout,webcrypto);
const name='Задачи — 2026-12-14.md';
function mock(text){
  let source=text,abort=false,writeHook=null;
  const handle={
    getFile:async()=>new File([source],name),
    queryPermission:async()=>handle.permission,
    requestPermission:async()=>handle.permission,
    permission:'granted',
    async createWritable(){
      let temp;
      return {
        async write(s){temp=s;if(writeHook)writeHook()},
        async abort(){abort=true},
        async close(){source=temp},
      }
    }
  }
  browser.showOpenFilePicker=async()=>[handle];
  return {handle,get source(){return source},set source(s){source=s},get abort(){return abort},set hook(cb){writeHook=cb}};
}
const content=['\ufeff---','- [ ] Metadata','---','# Today','- [ ] **Bold** [[Project|link]] + [mail](https://local.test)','  1. private','    - [ ] nested','## A','- [ ] same','## B','- [ ] same','- [X] Done','~~~lang','- [ ] example','~~~','<!--','- [ ] ignore','-->',''].join('\r\n');
test('HQ | preserve raw CRLF/BOM, markdown, links, headings, comments, code and nested text', async()=>{
 const f=mock(content),m=hqMarkdown('a');
 const note=await m.pick();assert.equal(note.name,name);assert.equal(m.info().writable,true);
 assert.deepEqual(note.rows.map(r=>r.title),['Bold link + mail','same','same','Done']);
 assert.equal(note.rows[3].done,true);assert.notEqual(note.rows[1].id,note.rows[2].id);
 const rows=note.rows.map((r,i)=>({...r,done:i===0||i===2}));
 assert.deepEqual(await m.write(rows),{changed:2,skipped:0});
 assert.equal(f.source,content.replace('[ ] **Bold','[x] **Bold').replace('## B\r\n- [ ]','## B\r\n- [x]'));
 assert.deepEqual(await m.write(rows),{changed:0,skipped:0});
 assert.deepEqual((await m.refresh()).rows.map(r=>r.id),rows.map(r=>r.id));
 await m.forget();assert.deepEqual(m.info(),{name:'',writable:false});assert.equal(await m.refresh(),null);
});
test('HQ | merge distinct titles, skip edited, duplicate and explicitly unchecked rows',async()=>{
 const f=mock(content),m=hqMarkdown('b'),{rows}=await m.pick();
 f.source=f.source.replace('## B','## C').replace('## A','## B').replace('## C','## A').replace('[X]','[ ]');
 assert.deepEqual(await m.write(rows.map(r=>({...r,done:true}))),{changed:1,skipped:3});
 assert.deepEqual(await m.write(rows.map(r=>({...r,done:true}))),{changed:0,skipped:3});
 assert.equal(f.source.includes('[x] same'),false);assert.ok(f.source.includes('[ ] Done'));
 await m.refresh();
 f.source=f.source.replace('**Bold**','modified').replace('- [ ] same','');
 assert.deepEqual(await m.write(rows.map(r=>({...r,done:true}))),{changed:1,skipped:3});
});
test('HQ | concurrent editor never overwritten during commit',async()=>{
 const f=mock('- [ ] Task'),m=hqMarkdown('c'),n=await m.pick();
 f.hook=()=>{f.source+='\neditor'};
 assert.deepEqual(await m.write([{...n.rows[0],done:true}]),{changed:0,skipped:1});
 assert.equal(f.abort,true);assert.equal(f.source,'- [ ] Task\neditor');
});
test('HQ | readonly picker and copy download',async()=>{
 const f=mock('- [ ] One\n# test\n'),m=hqMarkdown('d');delete browser.showOpenFilePicker;
 let blob,download;
 browser.document={body:{appendChild(){}},createElement(kind){return {remove(){},click(){if(kind==='input'){this.files=[new File([f.source],name)];this.onchange()}else download=this.download}}}};
 const old=browser.URL.createObjectURL;
 browser.URL.createObjectURL=b=>{blob=b;return 'blob:local'};
 try{
   const n=await m.pick();assert.equal(m.info().writable,false);
   assert.deepEqual(await m.download([{...n.rows[0],done:true}]),{changed:1,skipped:0});
   assert.equal(await blob.text(),'- [x] One\n# test\n');assert.ok(download.endsWith('Штаб.md'));
   assert.equal(f.source,'- [ ] One\n# test\n');
 }finally{browser.URL.createObjectURL=old;delete browser.document}
});
test('HQ | per profile files, silent restore, picker cancel and revoked permission',async()=>{
 const db=new Map();browser.indexedDB={open(){
  const req={result:{close(){},transaction(){
   const tx={objectStore(){return {get(k){return {result:db.get(k)}},put(h,k){db.set(k,h);return {}},delete(k){db.delete(k);return {}}}}};
   queueMicrotask(()=>tx.oncomplete());return tx;
  }}};
  queueMicrotask(()=>req.onsuccess());return req;
 }};
 const f=mock('- [ ] X'),m=hqMarkdown('u1');const n=await m.pick();
 assert.deepEqual(await hqMarkdown('u1').restore(),n);
 assert.equal(await hqMarkdown('u2').restore(),null);
 browser.showOpenFilePicker=async()=>{throw new DOMException('','AbortError')};
 assert.equal(await m.pick(),null);assert.equal(m.info().name,name);
 f.handle.permission='denied';
 assert.equal(await hqMarkdown('u1').restore(),null);
 await assert.rejects(()=>m.write([{...n.rows[0],done:true}]));
 await m.forget();assert.equal(db.size,0);delete browser.indexedDB;
});

// Daily file selection, guarded one-byte writes and WebCrypto compatibility
const day='2026-12-15',filename=(d=day)=>'Задачи — '+d+'.md';
const settings={url:'wss://hq.invalid/hq',channel:'a'.repeat(64),secret:'b'.repeat(64)};
const {key}=config(settings);
function fixture(t){
  const dir=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'hq-bridge-fixture-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test('HQ | Local calendar, daily folder, CRLF, UTF-8 offsets, sync and midnight',t=>{
  assert.equal(localDate(new Date(2026,11,15,0,0,1)),day);
  const root=fixture(t),dir=path.join(root,'Проекты'),file=path.join(dir,filename());
  fs.mkdirSync(dir);
  let date=day;const link=connectFolder(root,()=>date);
  fs.writeFileSync(path.join(root,'Задачи - '+date+'.md'),'- [ ] wrong name');
  assert.equal(link.snapshot().missing,true);assert.equal(link.snapshot(),null);
  const raw='**Задание** [[Справочник|тест]] 😊 [проверка](https://private.invalid) <!-- скрыто -->';
  const source=['\uFEFF---','- [ ] hidden','---','<!--','- [ ] hidden','-->','~~~','- [ ] hidden','~~~',
    '# Не выгружать', '1) [ ] '+raw,' * [X] Готово', '   + [ ] Следующее',''].join('\r\n');
  fs.writeFileSync(file,source);
  const payload=link.snapshot(),{rows}=payload;
  assert.equal(payload.date,day);assert.equal(payload.name,filename());assert.equal(payload.missing,false);
  assert.equal(rows.length,3);
  const id=createHash('sha256').update(JSON.stringify([filename(),raw,0])).digest('hex').slice(0,40);
  assert.deepEqual(rows[0],{id,title:'Задание тест 😊 проверка',done:false});
  assert.equal(rows[1].done,true);
  assert.doesNotMatch(JSON.stringify(payload),/hidden|скрыто|private|Справочник|выгружать/);
  assert.equal(link.snapshot(),null);
  assert.equal(link.mark({date,id}),true);assert.equal(link.mark({date,id}),false);
  assert.equal(fs.readFileSync(file,'utf8'),source.replace('1) [ ]','1) [x]'));
  const updated=link.snapshot();assert.deepEqual(updated.rows[0],{...rows[0],done:true});
  date='2026-12-16';
  assert.equal(link.mark({date:day,id:rows[2].id}),false);
  const missing=link.snapshot();assert.equal(missing.missing,true);assert.equal(missing.date,date);
  assert.deepEqual(missing.rows,[]);assert.equal(link.snapshot(),null);
  fs.writeFileSync(path.join(root,filename(date)),'\uFEFF- [ ] Сегодня');
  const next=link.snapshot();assert.equal(next.rows[0].title,'Сегодня');
  assert.equal(link.mark({date,id:next.rows[0].id}),true);
  assert.equal(fs.readFileSync(path.join(root,filename(date)),'utf8'),'\uFEFF- [x] Сегодня');
});
test('HQ | Reject stale commands, duplicates, changed and externally replaced notes',t=>{
  const root=fixture(t),file=path.join(root,filename()),link=connectFolder(root,()=>day);
  const text='- [ ] A\n- [ ] **A**\n- [ ] B\n- [ ] B\n- [ ] C';
  fs.writeFileSync(file,text);const {rows}=link.snapshot();
  assert.equal(new Set(rows.map(x=>x.id)).size,5);
  const done=(i,date=day)=>link.mark({date,id:rows[i].id});
  for(let i=0;i<4;i++)assert.equal(done(i),false);
  assert.equal(done(4,'2026-12-16'),false);assert.equal(link.mark({date:day,id:'a'.repeat(40)}),false);
  fs.appendFileSync(file,'\n# Edited');assert.equal(done(4),false);
  assert.equal(link.snapshot(),null);
  fs.renameSync(file,file+'.old');fs.copyFileSync(file+'.old',file);
  assert.equal(done(4),false);assert.equal(fs.readFileSync(file,'utf8'),text+'\n# Edited');
  link.snapshot(true);assert.equal(done(4),true);
});
test('HQ | Reject symlinks, hard links, invalid UTF-8 and oversized notes',t=>{
  const root=fixture(t),other=fixture(t),external=path.join(other,filename()),file=path.join(root,filename());
  const link=connectFolder(root,()=>day);
  fs.writeFileSync(external,'- [ ] immutable');fs.copyFileSync(external,file);
  const [{id}]=link.snapshot().rows;
  fs.unlinkSync(file);fs.symlinkSync(external,file);
  assert.equal(link.mark({date:day,id}),false);assert.equal(link.snapshot(true).missing,true);
  fs.unlinkSync(file);fs.linkSync(external,file);
  assert.equal(link.snapshot(true).missing,true);fs.unlinkSync(file);
  const dir=path.join(root,'Проекты');
  fs.symlinkSync(other,dir,'dir');
  assert.equal(link.snapshot(true).missing,true);assert.throws(()=>connectFolder(dir));
  assert.equal(fs.readFileSync(external,'utf8'),'- [ ] immutable');
  fs.writeFileSync(file,Buffer.from([255]));assert.equal(link.snapshot(true).missing,true);
  fs.truncateSync(file,8*1024*1024+1);assert.equal(link.snapshot(true).missing,true);
});
test('HQ | Cap body, detect duplicates beyond included rows, limit individual titles',t=>{
  const root=fixture(t),file=path.join(root,filename());
  const lines=Array.from({length:1000},(_,i)=>'- [ ] '+i+'я'.repeat(200));
  fs.writeFileSync(file,[...lines,lines[0]].join('\n'));
  const link=connectFolder(root,()=>day),snap=link.snapshot();
  assert.equal(snap.truncated,true);assert.ok(snap.rows.length>50&&snap.rows.length<1000);
  assert.ok(snap.rows.every(x=>x.title.length===160));
  assert.ok(Buffer.byteLength(JSON.stringify(snap))<=48000);
  assert.ok(Buffer.byteLength(JSON.stringify(seal(key,snap)))<65536);
  assert.equal(link.mark({date:day,id:snap.rows[0].id}),false);
  assert.equal(link.mark({date:day,id:snap.rows[1].id}),true);
  assert.throws(()=>seal(key,{text:'X'.repeat(48000)}));
});
test('HQ | WebCrypto interoperability, envelope validation and URL restrictions',async()=>{
  const aes=await subtle.importKey('raw',key,{name:'AES-GCM'},false,['encrypt','decrypt']);
  const snap={date:day,name:filename(),rows:[{id:'1'.repeat(40),title:'Проверка',done:false}],missing:false,at:123};
  const env=seal(key,snap);
  assert.notEqual(env.iv,seal(key,snap).iv);
  const plain=await subtle.decrypt({name:'AES-GCM',iv:Buffer.from(env.iv,'base64')},aes,Buffer.from(env.data,'base64'));
  assert.deepEqual(JSON.parse(Buffer.from(plain).toString()),snap);
  const payload={date:day,id:snap.rows[0].id},iv=Buffer.alloc(12,4);
  const enc=await subtle.encrypt({name:'AES-GCM',iv},aes,Buffer.from(JSON.stringify(payload)));
  const msg={t:'mark',iv:iv.toString('base64'),data:Buffer.from(enc).toString('base64')};
  assert.deepEqual(markData(key,msg),payload);
  assert.throws(()=>markData(Buffer.alloc(32),msg));
  assert.throws(()=>markData(key,{...msg,data:msg.data.slice(1)}));
  assert.throws(()=>markData(key,{...env,t:'mark'}));
  assert.throws(()=>markData(key,{...seal(key,{...payload,filename:'foo'}),t:'mark'}));
  for(const url of ['ws://somewhere.invalid/hq','https://localhost/hq','wss://u:p@test.invalid/hq','wss://test.invalid/hq?secret','ws://localhost/other'])assert.throws(()=>config({...settings,url}));
  assert.ok(config({...settings,url:'ws://localhost:3000/hq'}));
  assert.throws(()=>config({...settings,channel:settings.secret}));
});
test('HQ | Downloadable source runs with prefixed config, mocked WebSocket, timers and replay protection',t=>{
  const root=fixture(t),file=path.join(root,filename(localDate())),text='- [ ] Изолированный тест';
  fs.writeFileSync(file,text);
  const emitted=[],logs=[],sockets=[],mod={},timers=new Map(),proc=new EventEmitter();
  const loader=Object.assign(x=>require(x),{main:mod});
  const log=x=>logs.push(x);
  class Socket{
    constructor(url){assert.equal(url,settings.url);this.readyState=1;this.bufferedAmount=0;sockets.push(this)}
    send(x){emitted.push(JSON.parse(x))}
    close(){this.readyState=3}
    message(packet){this.onmessage({data:JSON.stringify(packet)})}
  }
  const set=(fn,ms)=>{timers.set(ms,fn);return ms},clear=ms=>timers.delete(ms);
  Object.assign(proc,{argv:['node','hq-link.cjs',root],versions:{node:'22.0.0'}});
  const ctx={module:mod,require:loader,URL,Buffer,TextDecoder,process:proc,console:{log,warn:log,error:log},
    WebSocket:Socket,setTimeout:set,clearTimeout:clear,setInterval:set,clearInterval:clear};
  assert.equal(source.includes('</script>'),false);
  vm.runInNewContext('const HQ_CONFIG='+JSON.stringify(settings)+';\n'+source,ctx);
  const socket=sockets[0];socket.onopen();
  assert.deepEqual(emitted[0],{t:'bridge',channel:settings.channel});assert.equal(emitted[1].t,'snapshot');
  timers.get(15000)();assert.equal(emitted.length,2);
  socket.message({t:'refresh'});socket.message({t:'refresh'});assert.equal(emitted.length,3);
  const id=extract(filename(localDate()),Buffer.from(text)).rows[0].id;
  const mark={...seal(key,{date:localDate(),id}),t:'mark'};
  socket.message(mark);assert.equal(fs.readFileSync(file,'utf8'),text.replace('[ ]','[x]'));
  assert.equal(emitted.length,4);
  fs.writeFileSync(file,text);timers.get(15000)();assert.equal(emitted.length,5);
  socket.message(mark);assert.equal(fs.readFileSync(file,'utf8'),text);
  const failed={...seal(key,{date:localDate(),id:'5'.repeat(40)}),t:'mark'};
  const n=emitted.length;socket.message(failed);
  assert.equal(emitted.length,n+1);assert.equal(fs.readFileSync(file,'utf8'),text);
  socket.onclose();timers.get(1000)();sockets[1].onopen();
  assert.equal(emitted.at(-1).t,'snapshot');
  for(const privateText of ['Изолированный',settings.secret,root])assert.ok(!JSON.stringify([emitted,logs]).includes(privateText));
  proc.emit('SIGTERM');assert.equal(sockets[1].readyState,3);assert.equal(timers.has(15000),false);
});

// A separate local-only Express instance lets the test shut down PeerJS timers.
// Launch the generated file as a real Node process just as the owner would.
test('HQ | downloaded helper, real local /hq, refresh and encrypted confirmation',{timeout:15000},async t=>{
  const root=fixture(t);
  const server=spawn(process.execPath,[require.resolve('../server.js')],{
    env:{...process.env,HOST:'127.0.0.1',PORT:'0'},stdio:['ignore','pipe','inherit']
  });
  let ws,helper;
  async function stop(child){
    if(child?.exitCode===null&&child.signalCode===null&&child.kill()){
      await once(child,'exit',{signal:AbortSignal.timeout(4000)});
    }
  }
  try{
    const [line]=await once(server.stdout,'data',{signal:t.signal});
    const address=String(line).match(/127\.0\.0\.1:\d+/)[0];
    const url='ws://'+address+'/hq';
    const random=()=>randomBytes(32).toString('hex');
    const cfg={url,channel:random(),secret:random()};
    const date=localDate(),note=path.join(root,filename(date)),script=path.join(root,'hq-link.cjs');
    const title='Тест на локальном сервере';
    fs.writeFileSync(note,'# Internal\n- [ ] '+title+'\n');
    fs.writeFileSync(script,'const HQ_CONFIG='+JSON.stringify(cfg)+';\n'+source,{mode:0o600});
    const aes=await subtle.importKey('raw',Buffer.from(cfg.secret,'hex'),{name:'AES-GCM'},false,['encrypt','decrypt']);
    ws=new WebSocketClient(url,{origin:'http://'+address});
    const stream=on(ws,'message',{close:['close'],signal:t.signal});
    const send=m=>ws.send(JSON.stringify(m));
    async function read(type){
      const {value,done}=await stream.next();
      assert.ok(!done,'Disconnected before '+type);
      const msg=JSON.parse(value[0].toString());
      assert.equal(msg.t,type);
      return msg;
    }
    async function nextSnapshot(){
      const m=await read('snapshot');
      assert.deepEqual(Object.keys(m).sort(),['data','iv','t']);
      const raw=await subtle.decrypt({name:'AES-GCM',iv:Buffer.from(m.iv,'base64')},aes,Buffer.from(m.data,'base64'));
      return JSON.parse(Buffer.from(raw).toString());
    }
    await once(ws,'open',{signal:t.signal});
    send({t:'hi',key:random(),name:'Тестер'});
    await read('home');await read('roster');await read('online');
    send({t:'watch',channel:cfg.channel});
    assert.equal((await read('sync')).connected,false);
    helper=spawn(process.execPath,[script,root],{stdio:['ignore','ignore','inherit']});
    assert.equal((await read('sync')).connected,true);
    const first=await nextSnapshot();
    assert.equal(first.date,date);assert.equal(first.rows.length,1);assert.equal(first.rows[0].title,title);
    fs.appendFileSync(note,'- [ ] Следующая\n');
    send({t:'refresh'});
    const second=await nextSnapshot();
    assert.equal(second.rows.length,2);assert.equal(second.rows[0].id,first.rows[0].id);
    const iv=randomBytes(12);
    const data=await subtle.encrypt({name:'AES-GCM',iv},aes,Buffer.from(JSON.stringify({date,id:second.rows[1].id})));
    send({t:'mark',iv:iv.toString('base64'),data:Buffer.from(data).toString('base64')});
    assert.deepEqual((await nextSnapshot()).rows.map(r=>r.done),[false,true]);
    assert.equal(fs.readFileSync(note,'utf8'),'# Internal\n- [ ] '+title+'\n- [x] Следующая\n');
    await stop(helper);
    assert.equal((await read('sync')).connected,false);
  }finally{
    ws?.terminate();
    await Promise.all([stop(helper),stop(server)]);
  }
});
