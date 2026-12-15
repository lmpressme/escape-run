'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {readFileSync}=require('node:fs');
// Hits are judged against the target's poses from the last 400 ms, which is
// roughly what a remote attacker sees on screen. Older poses never count.
const source=readFileSync(require.resolve('../server.js'),'utf8');
const attach=new Function('require',source.slice(source.indexOf('function attachHeadquarters('))+
  '\nreturn attachHeadquarters;')(require);
function room(t){
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:Date.UTC(2026,1,1)});
  const hub=new EventEmitter();hub.clients=new Set();
  attach(hub);t.after(()=>hub.emit('close'));
  function player(n){
    const ws=new EventEmitter(),packets=[];
    const send=m=>ws.emit('message',Buffer.from(JSON.stringify(m)),false);
    Object.assign(ws,{readyState:1,bufferedAmount:0,send:s=>packets.push(JSON.parse(s)),ping:()=>ws.emit('pong'),
      close:(code=1000)=>{ws.readyState=3;hub.clients.delete(ws);ws.emit('close',code)},terminate:()=>ws.close(1006)});
    hub.clients.add(ws);hub.emit('connection',ws);
    send({t:'hi',club:true,key:n.toString(16).padStart(64,'0'),name:'Игрок '+n});
    const packet=type=>packets.findLast(m=>m.t===type);
    return {send,packet,code:packet('home').code,pose:(z,yaw=0,h=0,x=0)=>send({t:'pose',x,z,yaw,h})};
  }
  const a=player(1),b=player(2);b.send({t:'join',code:a.code});
  a.send({t:'launch'});a.pose(1.5);b.pose(0,Math.PI);
  return {a,b,player,tick:ms=>t.mock.timers.tick(ms)};
}

test('Lag | a punch lands on where the target was a moment ago, not after it is gone',t=>{
  const {a,b,tick}=room(t);
  tick(100);b.pose(-3,Math.PI);tick(150);
  a.send({t:'bonk',to:'G1'});
  assert.equal(a.packet('bonk').to,'G1','target ran off 150 ms ago and still counts');
  tick(600);a.send({t:'bonk',to:'G1'});
  assert.equal(a.packet('bonk')?.to,'G1','rejected bonk sends nothing new');
  b.pose(-3.2,Math.PI);tick(500);
  const before=a.packet('bonk');a.send({t:'bonk',to:'G1'});
  assert.equal(a.packet('bonk'),before,'out of reach for over 400 ms is a miss');
});

test('Lag | a kick uses the same short history and keeps the facing rule',t=>{
  const {a,b,tick}=room(t);
  tick(100);b.pose(-3,Math.PI);tick(200);
  a.send({t:'kick',to:'G1'});assert.equal(a.packet('kick').to,'G1');
  b.pose(1.5,Math.PI,0,0);tick(2000);b.pose(3,Math.PI);a.pose(1.5);tick(100);
  a.send({t:'kick',to:'G1'});assert.equal(a.packet('kick').to,'','a target behind the attacker is never hit');
});

test('Open house | listed for everyone signed in, joinable without friendship, gone when closed',async t=>{
  const {a,b,player}=room(t);
  const flush=()=>new Promise(setImmediate);
  const c=player(3);
  assert.deepEqual(c.packet('openHouses').list,[],'nothing is listed before the owner opens the house');
  a.send({t:'openHouse',on:true});await flush();
  const [entry]=c.packet('openHouses').list;
  assert.equal(entry.code,a.code);assert.equal(entry.n,2);assert.equal(entry.name,'Игрок 1');
  assert.deepEqual(Object.keys(entry).sort(),['busy','code','n','name'],'no ids or other details');
  b.send({t:'openHouse',on:false});await flush();
  assert.equal(c.packet('openHouses').list.length,1,'only the owner can close it');
  c.send({t:'join',code:entry.code});await flush();
  assert.equal(c.packet('home').code,a.code,'a stranger joins with one click');
  assert.equal(c.packet('openHouses').list[0].n,3);
  a.send({t:'openHouse',on:false});await flush();
  assert.equal(c.packet('openHouses').list.length,0);
});
