'use strict';
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes,createHash}=require('node:crypto');
const {spawn}=require('node:child_process');
const {once,on}=require('node:events');
const WebSocket=require('ws');
const options={timeout:8000};
let server,url;

before(async()=>{
  server=spawn(process.execPath,[require.resolve('../server.js')],{
    env:{...process.env,HOST:'127.0.0.1',PORT:'0'},stdio:['ignore','pipe','inherit']
  });
  const [line]=await once(server.stdout,'data',{signal:AbortSignal.timeout(7000)});
  url='ws://'+String(line).match(/127\.0\.0\.1:\d+/)[0]+'/hq';
});
after(async()=>{
  if(server?.exitCode===null&&server.kill())await once(server,'exit',{signal:AbortSignal.timeout(7000)});
});

// Synthetic profiles only. Consume room traffic in order without arbitrary sleeps.
const key=()=>randomBytes(32).toString('hex');
const id=k=>createHash('sha256').update(k).digest('hex').slice(0,12);
async function player(t,name,k=key(),friends=[],props={}){
  const ws=new WebSocket(url,{origin:new URL(url.replace('ws:','http:')).origin});
  t.after(()=>ws.terminate());
  const events=on(ws,'message',{signal:t.signal,close:['close']});
  await once(ws,'open',{signal:t.signal});
  const send=(type,fields)=>ws.send(JSON.stringify({t:type,...fields}));
  async function next(type,accept=()=>true,forbid){
    for(;;){
      const {value,done}=await events.next();
      assert.ok(!done,name+' disconnected before '+type);
      const m=JSON.parse(value[0].toString());
      if(forbid)assert.notEqual(m.t,forbid);
      if(m.t===type&&accept(m))return m;
    }
  }
  const roster=async()=> (await next('roster')).members;
  const presence=(who,state)=>next('online',m=>m.ids.includes(who.id)&&m.where[who.id]===state);
  send('hi',{club:true,name,key:k,friends:friends.map(id),...props});
  const home=await next('home');
  const noInvite=()=>{send('watch',{channel:''});return next('sync',undefined,'invite')};
  return {id:id(k),send,next,roster,presence,noInvite,drop:()=>ws.terminate(),code:home.code,
    profile:(await roster())[0],online:await next('online')};
}

test('Wardrobe | level thresholds, invalid style and tone, and level-only updates',options,async t=>{
  const a=await player(t,'Ира',key(),[],{style:4,tone:6,look:5,level:-2});
  const check=({level,style,tone,look},expected)=>assert.deepEqual([level,style,tone,look],expected);
  check(a.profile,[1,0,0,5]);
  async function outfit(style,tone,level,allowed,color){
    a.send('wear',{style,tone,level:9999,look:0});
    check((await a.roster())[0],[level,allowed,color,5]);
  }
  await outfit(2,5,1,2,5);
  await outfit(3,0,1,0,0);
  a.send('look',{levelOnly:true,level:2});
  check((await a.roster())[0],[2,0,0,5]);
  await outfit(3,4,2,3,4);
  await outfit(4,-1,2,0,0);
  a.send('look',{levelOnly:true,level:10000});
  check((await a.roster())[0],[9999,0,0,5]);
  for(const v of [-1,5.5,'2',9])await outfit(v,v,9999,0,0);
  await outfit(4,5,9999,4,5);
  a.send('look',{levelOnly:true,level:1});
  check((await a.roster())[0],[1,0,5,5]);
});

test('Wardrobe | shared outfit, unique group colors and personal color after leaving',options,async t=>{
  const host=await player(t,'Вика',key(),[],{look:4});
  const guest=await player(t,'Олег',key(),[],{look:4,level:3,style:4,tone:5});
  guest.send('join',{code:host.code});
  const joined=await host.roster();
  assert.deepEqual(joined,await guest.roster());
  assert.deepEqual(joined.map(m=>[m.look,m.style,m.tone]),[[4,0,0],[0,4,5]]);
  guest.send('wear',{change:true,look:4,style:1,tone:2});
  await guest.next('notice');
  const next=await guest.roster();
  assert.deepEqual(next,await host.roster());
  assert.deepEqual(next.map(m=>[m.look,m.style,m.tone]),[[4,0,0],[0,1,2]]);
  guest.send('return');
  assert.equal((await guest.roster())[0].look,4);
});

test('Club | mutual presence, invite again, match status and independent round',options,async t=>{
  const x=key(),y=key(),z=key();
  const a=await player(t,'Аня',x,[y]);
  const b=await player(t,'Лев',y,[x,z]);
  const c=await player(t,'Ян',z,[x,y]);
  assert.deepEqual(c.online.where,{[b.id]:'lobby'});
  async function invite(){
    a.send('invite',{id:b.id});
    const {code}=await b.next('invite');
    await a.next('notice');
    assert.equal(code,a.code);
    b.send('join',{code});
    assert.equal((await b.next('home')).owner,a.id);
    await c.presence(b,'party');
  }
  await invite();
  a.send('invite',{id:b.id});
  assert.match((await a.next('notice')).text,/уже в твоей группе/);
  a.send('choose',{mode:'spy',map:'town'});a.send('launch');
  assert.equal((await a.next('stage')).club.play,'spy');
  await c.presence(b,'match');
  c.send('invite',{id:b.id});assert.match((await c.next('notice')).text,/раунда/);
  a.send('back');assert.equal((await a.next('stage')).club.play,'lobby');
  await c.presence(b,'party');
  b.send('return');await c.presence(b,'lobby');
  await invite();
  b.send('outside',{on:true});await c.presence(b,'match');
  b.send('outside',{on:false});await c.presence(b,'party');
  b.send('outside',{on:true});await c.presence(b,'match');
  a.send('launch');
  assert.equal((await b.next('home')).owner,b.id);
  assert.equal((await a.next('stage')).club.play,'spy');
  b.send('outside',{on:false});await c.presence(b,'lobby');
});

test('Club | offline invite, brief disconnect, replay and dismissal',options,async t=>{
  const x=key(),y=key(),z=key();
  const a=await player(t,'Вера',x,[y,z]);
  for(const k of [y,z]){
    a.send('invite',{id:id(k)});
    await a.next('notice');
  }
  const b=await player(t,'Коля',y,[x]);
  const first=await b.next('invite');
  assert.equal(first.code,a.code);
  assert.ok(first.ticket&&first.ttl>0&&first.ttl<=180000);
  b.drop();
  const state=await a.next('online',m=>m.where[b.id]==='recovering');
  assert.ok(!state.ids.includes(b.id));
  const back=await player(t,'Коля',y,[x]);
  await a.presence(back,'lobby');
  assert.equal((await back.next('invite')).ticket,first.ticket);
  back.send('dismissInvite',{id:a.id,ticket:first.ticket});
  back.send('presence');
  await back.noInvite();
  const stranger=await player(t,'Саша',z);
  assert.deepEqual(stranger.online.ids,[]);
  await stranger.noInvite();
});

test('Club | replacing a stale socket or changing host group cancels old invites',options,async t=>{
  const x=key(),y=key(),z=key(),tab=key().slice(0,32);
  const a=await player(t,'Ева',x,[y,z],{tab});
  a.send('invite',{id:id(y)});
  await a.next('notice');
  const back=await player(t,'Ева',x,[y,z],{tab});
  const b=await player(t,'Денис',y,[x]);
  await b.noInvite();
  back.send('invite',{id:id(z)});
  await back.next('notice');
  back.send('join',{code:b.code});
  assert.equal((await back.next('home')).owner,b.id);
  const c=await player(t,'Юра',z,[x]);
  await c.noInvite();
});
