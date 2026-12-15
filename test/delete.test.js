'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {webcrypto}=require('node:crypto'),vm=require('node:vm');
const html=require('node:fs').readFileSync(require('node:path').join(__dirname,'../client/index.html'),'utf8');
const source=['hqVault','hqMarkdown'].map(name=>html.match(new RegExp('^function '+name+'\\([^)]*\\)\\{[\\s\\S]*?^\\}','m'))[0]).join('\n');
const key=id=>'escape.hq.v1.'+id,bell=id=>'why.inviteBell.'+id,pin='12345678';
const auto='escape.hq.autologin.v1';
function device(){
  // No files on disk, browser storage, network or real profile IDs.
  const data=new Map(),notes=new Map(),folders=new Map(),session=new Map(),state={};
  const localStorage={get length(){return data.size},key:i=>[...data.keys()][i],
    getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)};
  const indexedDB={open(name){
    const req={result:{close(){},transaction(table){
      const map={notes,folders,session}[table];
      assert.ok(map,'unknown table in '+name);
      const tx={objectStore:()=>({
        get(k){const r={result:map.get(k)};queueMicrotask(()=>r.onsuccess?.());return r},
        delete(k){if(!state.blocked)map.delete(k);return {}}
      })};
      queueMicrotask(()=>queueMicrotask(()=>state.blocked?tx.onabort():tx.oncomplete()));
      return tx;
    }}};
    queueMicrotask(()=>{state.onOpen?.(name);req.onsuccess()});
    return req;
  }};
  const locks={async request(name,options,run){
    assert.ok(options.ifAvailable);
    return run(name==='escape.hq.active.'+state.busy?null:{});
  }};
  const ctx={crypto:webcrypto,localStorage,indexedDB,navigator:{locks},TextEncoder,TextDecoder,btoa,atob,Uint8Array,setTimeout,clearTimeout};
  const {v,md}=vm.runInNewContext(source+'\n({v:hqVault(),md:hqMarkdown})',ctx);
  async function create(name){
    const p=await v.create(name,pin);
    notes.set(p.id,{});folders.set(p.id,{});data.set(bell(p.id),'1');
    return p;
  }
  function check(id,exists){
    for(const found of [data.has(key(id)),data.has(bell(id)),notes.has(id),folders.has(id)])assert.equal(found,exists);
  }
  function remember(id){
    const token=id+':'+'a'.repeat(32);data.set(auto,token);session.set('last',{id,token});
  }
  return {v,md,data,session,state,create,check,remember};
}

test('Delete | confirmation, current identity and revision are mandatory, concurrent saves cannot resurrect a profile',async()=>{
  const {v,md,create,check,data,session,remember}=device();
  const other=await create('Other'),me=await create('My profile'),note=md(me.id);
  const ok='УДАЛИТЬ',yes=()=>true;
  await assert.rejects(v.erase(other,ok,note,yes));
  await assert.rejects(v.erase(me,'удалить',note,yes));
  await assert.rejects(v.erase(me,ok,note,()=>false));
  await assert.rejects(v.erase(me,ok,md(other.id),yes));
  check(other.id,true);check(me.id,true);
  const saved=data.get(key(me.id));data.set(key(me.id),saved+' ');
  await assert.rejects(v.erase(me,ok,note,yes),{code:'STALE'});check(me.id,true);
  data.set(key(me.id),saved);remember(me.id);
  await Promise.all([v.save(),v.erase(me,ok,note,yes),v.save()]);
  check(other.id,true);check(me.id,false);
  assert.equal(data.has(auto),false);assert.equal(session.size,0);
  await assert.rejects(v.open(me.id,pin));
  assert.equal((await v.open(other.id,pin)).id,other.id);
});

test('Delete | only explicitly selected same-name duplicates are removed while signed out',async()=>{
  const {v,data,create,check,remember,session,state}=device();
  const main=await create('Ice'),a=await create('ＩＣＥ'),b=await create('lce');
  const spare=await create('ice'),other=await create('Ices');
  const purge=(ids,similar)=>v.eraseDuplicates(main.id,ids,similar);
  await assert.rejects(purge([a.id]));await v.close();
  for(const ids of [[],[main.id],[a.id,a.id],[a.id,other.id],[b.id],['bad']])
    await assert.rejects(purge(ids));
  await assert.rejects(purge([b.id],'true'));
  await assert.rejects(v.eraseDuplicates('000000000000',[a.id]));
  state.busy=b.id;await assert.rejects(purge([a.id,b.id],true),/другой вкладке/);state.busy=null;
  for(const p of [main,a,b,spare,other])check(p.id,true);
  const kept=data.get(key(main.id));remember(main.id);
  assert.equal(await purge([a.id,b.id],true),2);
  check(a.id,false);check(b.id,false);
  for(const p of [main,spare,other])check(p.id,true);
  assert.equal(data.get(key(main.id)),kept);
  assert.equal(data.get(auto),session.get('last').token);
  assert.equal((await v.open(main.id,pin)).id,main.id);
});

test('Delete | blocked handle storage or concurrent changes to the kept profile stop the batch',async()=>{
  const {v,data,state,create}=device(),main=await create('Demo'),a=await create('demo');
  await v.close();
  const purge=()=>v.eraseDuplicates(main.id,[a.id]);
  state.blocked=true;await assert.rejects(purge());assert.ok(data.has(key(a.id)));state.blocked=false;
  state.onOpen=()=>{data.set(key(main.id),data.get(key(main.id))+' ');state.onOpen=null};
  await assert.rejects(purge(),{code:'STALE'});assert.ok(data.has(key(a.id)));
});

test('Delete | the profile sheet explains the host impact, honors cancellation and confirms only the viewed profile',async()=>{
  const i=html.indexOf(' function erasePage(){'),j=html.indexOf(' function focusPage(){',i);
  assert.ok(i>0&&j>i);
  const {v,md,create,check}=device(),user=await create('Host');
  const button={},form={dataset:{owner:user.id},isConnected:true,querySelector:()=>button};
  const input={id:'whyEraseWord',form};let changed;
  const ctx={p:user,md:md(user.id),vault:v,page:'eraseProfile',loading:false,active:false,directGame:false,inMatch:false,
    owns:()=>true,esc:s=>s,btn:(id,s)=>s,modal:{addEventListener:(k,f)=>{if(k==='input')changed=f}},
    logout(){ctx.p=null},notice(){},draw(){}};
  const {erasePage,confirmErase}=vm.runInNewContext(html.slice(i,j)+'\n({erasePage,confirmErase})',ctx);
  assert.match(erasePage(),/комната закроется для всех/);assert.match(erasePage(),/Отмена/);
  input.value='УДАЛИТ';changed({target:input});assert.equal(button.disabled,true);
  await confirmErase(form,input.value);check(user.id,true);
  input.value='УДАЛИТЬ';changed({target:input});assert.equal(button.disabled,false);
  ctx.page='profile';await confirmErase(form,input.value);check(user.id,true);
  ctx.page='eraseProfile';ctx.active=true;await confirmErase(form,input.value);check(user.id,true);
  ctx.active=false;await confirmErase(form,input.value);check(user.id,false);assert.equal(ctx.p,null);
});

test('Delete | sole local copy requires full ID, active list, exclusive lock, explicit local confirmation', async()=>{
  const {v,create,state,check,remember,session}=device();
  const single=await create('Example'),id=single.id,word='УДАЛИТЬ '+id;
  const remove=(text=word,fn=()=>true)=>v.eraseLocalCopy(id,text,fn);
  await assert.rejects(remove());
  await v.close();remember(id);
  await assert.rejects(remove('УДАЛИТЬ'));
  await assert.rejects(remove(word,()=>false));
  state.busy=id;await assert.rejects(remove(),/вкладке/);state.busy=null;
  check(id,true);
  await remove();check(id,false);assert.equal(session.size,0);assert.equal(v.list().length,0);
  const a=await create('A'),b=await create('B');await v.close();
  await assert.rejects(v.eraseLocalCopy(a.id,'УДАЛИТЬ '+a.id,()=>true));
  check(a.id,true);check(b.id,true);
});
