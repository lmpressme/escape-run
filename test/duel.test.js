'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {readFileSync}=require('node:fs');
// Run the complete /hq handler including handshake, seating, contact validation,
// cleanup and rate limiting. Only transport and clock are simulated.
const source=readFileSync(require.resolve('../server.js'),'utf8');
const attach=new Function('require',source.slice(source.indexOf('function attachHeadquarters('))+
  '\nreturn attachHeadquarters;')(require);
function room(t){
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:Date.UTC(2026,1,1)});
  const hub=new EventEmitter();hub.clients=new Set();
  attach(hub);t.after(()=>hub.emit('close'));
  const tick=ms=>t.mock.timers.tick(ms);
  function player(n){
    const ws=new EventEmitter(),packets=[];
    const send=m=>{ws.emit('message',Buffer.from(JSON.stringify(m)),false);assert.equal(ws.readyState,1)};
    Object.assign(ws,{readyState:1,bufferedAmount:0,send:s=>packets.push(JSON.parse(s)),ping:()=>ws.emit('pong'),
      close:(code=1000)=>{ws.readyState=3;hub.clients.delete(ws);ws.emit('close',code)},terminate:()=>ws.close(1006)});
    hub.clients.add(ws);hub.emit('connection',ws);
    send({t:'hi',club:true,key:n.toString(16).padStart(64,'0'),name:'Игрок '+n});
    const packet=type=>packets.findLast(m=>m.t===type);
    const duel=(op,fields)=>send({t:'duel',op,...fields});
    return {send,packets,packet,duel,last:()=>packet('duel'),events:op=>packets.filter(m=>m.t==='duel'&&m.op===op),
      code:packet('home').code,close:ws.close,act:(move,fields)=>duel('act',{move,...fields}),
      pose:(z,yaw=0,h=0,x=0)=>send({t:'pose',x,z,yaw,h}),
      tap:(to='G1',kind='bonk')=>send({t:kind,to})};
  }
  const a=player(1);
  function join(n){const p=player(n);p.send({t:'join',code:a.code});return p}
  const b=join(2),c=join(3);
  const reset=()=>{a.pose(1.5);b.pose(0,Math.PI);c.pose(1)};
  a.send({t:'launch'});reset();
  const offer=()=>{
    for(let i=0;i<3;i++){tick(600);a.tap()}
    assert.equal(a.last()?.op,'offer');
  };
  const invite=()=>{offer();a.duel('invite',{to:'G1'});assert.equal(b.last()?.op,'invite')};
  const start=()=>{invite();b.duel('accept');assert.equal(a.last().op,'start')};
  return {a,b,c,tick,offer,invite,start,reset,join};
}

test('Duel | only three confirmed hits by one player in 20 s unlock a private invitation',t=>{
  const {a,b,c,tick}=room(t);
  a.duel('invite',{to:'G1'});b.duel('accept');
  a.tap();a.tap();tick(600);a.tap('G2');tick(600);a.tap('G1','kick');
  assert(!a.last());assert.equal(a.packet('kick').to,'G1');
  tick(600);a.tap('G1','kick');assert.equal(a.packet('kick').to,'');
  b.pose(0,0,5);tick(600);a.tap();b.pose(-10);a.tap();
  assert(!a.last());b.pose(0,Math.PI);
  tick(20000);a.tap();tick(500);a.tap();assert(!a.last());
  tick(700);a.tap('G1','kick');
  assert.deepEqual(a.last(),{t:'duel',op:'offer',to:'G1',name:'Игрок 2',left:20});
  assert(!b.last()&&!c.last());
  a.duel('invite',{to:'G2'});b.duel('invite',{to:'H'});assert(!b.last()&&!c.last());
  a.duel('invite',{to:'G1',from:'G2'});
  assert.deepEqual(b.last(),{t:'duel',op:'invite',from:'H',to:'G1',fromName:'Игрок 1',toName:'Игрок 2',left:12});
  assert.deepEqual(a.last(),b.last());assert(!c.last());
  for(const p of [a,c]){p.duel('accept',{from:'H',to:'G1'});p.duel('decline')}
  c.duel('cancel');assert.equal(a.last().op,'invite');
  b.duel('decline');assert.equal(a.last().reason,'decline');assert.equal(b.last().op,'cancel');
  a.duel('invite',{to:'G1'});b.duel('accept');assert.equal(a.events('invite').length,1);
  assert(!a.events('start').length&&!c.last());
});

test('Duel | expiry, withdrawal, occupied desk, floor and distance are enforced again before acceptance',t=>{
  const {a,b,tick,offer,invite,reset}=room(t);
  offer();tick(20001);a.duel('invite',{to:'G1'});assert(!b.last());
  invite();tick(11999);assert.equal(a.last().op,'invite');
  tick(1);assert.equal(b.last().reason,'expired');b.duel('accept');assert(!a.events('start').length);
  invite();a.duel('cancel');assert.equal(b.last().reason,'cancel');
  invite();b.pose(0,0,5);assert.equal(a.last().reason,'distance');reset();
  invite();a.pose(5);assert.equal(b.last().reason,'distance');reset();
  a.pose(2.6,0,0,11.965);b.pose(1.43,Math.PI,0,11.965);
  invite();b.send({t:'sit',id:'desk1'});assert.equal(a.last().reason,'busy');
  assert.equal(b.packet('placeState').spots.G1,'desk1');
  for(let i=0;i<3;i++){tick(600);a.tap()}
  assert.equal(a.last().op,'cancel');b.send({t:'rise'});b.duel('accept');
  assert(!a.events('start').length);
});

test('Duel | countdown, permissions, protected opponents, block, recovery and range',t=>{
  const {a,b,c,tick,start}=room(t);
  start();const packet=a.last();
  assert.equal(packet.left,60);assert.equal(packet.count,3);assert.deepEqual(packet.hp,{H:100,G1:100});
  assert.deepEqual(packet,c.last());a.act('heavy');tick(2999);b.act('quick');
  assert.equal(a.last().count,1);assert(!a.last().hit);
  tick(1);assert.equal(b.last().count,0);assert.equal(a.last().left,60);
  c.act('upper',{seat:'H',to:'G1'});c.duel('cancel');a.act('invalid');a.act(['upper']);a.act('constructor');
  assert(!a.last().hit);assert.equal(a.last().op,'state');
  const count=c.packets.filter(m=>m.t==='bonk').length;
  a.tap();b.tap('H','kick');assert.equal(c.packets.filter(m=>m.t==='bonk').length,count);assert(!c.packet('kick'));
  c.tap();assert.equal(a.packet('bonk').to,'');tick(600);c.tap('G1','kick');assert.equal(b.packet('kick').to,'');
  c.send({t:'pairs',action:{type:'new'}});assert.ok(c.packet('pairs').pairs);
  const n=b.packets.filter(m=>m.t==='pairs').length;
  a.send({t:'pairs',action:{type:'new'}});assert.equal(b.packets.filter(m=>m.t==='pairs').length,n);
  b.act('block');assert.equal(a.last().block.G1,.76);
  a.act('quick',{seat:'G2',to:'G2',damage:999});assert.deepEqual(b.last().hit,
    {seat:'H',to:'G1',move:'quick',damage:1,miss:false,blocked:true});
  const first=b.last();tick(380);a.act('heavy');assert.equal(first,b.last());
  tick(10);a.act('low');assert.equal(b.last().hit.damage,8);assert.equal(b.last().hp.G1,91);
  tick(620);a.pose(2.4);a.act('upper');assert.equal(b.last().hit.miss,true);
  tick(1100);a.act('kick');assert.equal(b.last().hit.damage,13);
  tick(790);a.pose(1.5,Math.PI);a.act('heavy');assert.equal(b.last().hit.miss,true);
  tick(940);a.pose(1.5);b.act('heavy');assert.equal(c.last().hp.H,81);
  a.pose(11);assert.equal(a.last().reason,'distance');assert.equal(c.last().op,'end');
  assert.equal(b.last().winner,'');tick(64000);assert.equal(a.events('end').length,1);
});

test('Duel | KO is final, no persistent penalty, no new hit without consent',t=>{
  const {a,b,c,tick,start}=room(t);
  start();tick(3000);
  for(let i=0;i<5;i++){a.act('upper');tick(1100)}
  const end=b.last();assert.equal(end.op,'end');assert.equal(end.reason,'ko');
  assert.equal(end.winner,'H');assert.equal(end.hp.G1,0);
  assert.equal(b.events('state').filter(p=>p.hit).at(-1).hit.damage,12);
  assert.deepEqual(c.last(),end);assert(!a.packet('win')&&!b.packet('win'));
  b.act('quick');tick(66000);assert.equal(a.events('end').length,1);
  b.tap('H');assert.equal(a.packet('bonk').to,'H');
  start();assert.deepEqual(a.last().hp,{H:100,G1:100});
  a.duel('cancel');assert.equal(b.last().reason,'cancel');
});

test('Duel | timed draw, winner on points, travel, hiding and return to lobby',t=>{
  const {a,b,tick,start,reset}=room(t);
  start();tick(62999);assert.equal(a.last().left,1);tick(1);
  assert.equal(a.last().reason,'time');assert.equal(b.last().winner,'');
  start();tick(3000);b.act('quick');tick(60000);assert.equal(a.last().winner,'G1');
  start();a.send({t:'travel',map:'maze'});assert.equal(b.last().reason,'mode');
  reset();start();a.send({t:'hiding',op:'invite'});assert.equal(b.last().reason,'mode');
  a.send({t:'hiding',op:'leave'});start();a.send({t:'back'});assert.equal(a.last().reason,'mode');
  const n=b.events('offer').length;reset();b.tap('H');tick(600);b.tap('H');tick(600);b.tap('H');
  assert.equal(b.events('offer').length,n);
});

test('Duel | a disconnected player cannot leave an invitation or consent on a reused seat',t=>{
  const {a,b,c,tick,invite,join}=room(t);
  invite();b.close();assert.equal(a.last().reason,'leave');
  const d=join(4);assert.equal(d.packet('home').seat,'G1');d.pose(0,Math.PI);d.duel('accept');assert(!d.last());
  for(let i=0;i<3;i++){tick(600);a.tap()}
  a.duel('invite',{to:'G1'});d.duel('accept');assert.equal(c.last().op,'start');
  const late=join(5);assert.equal(late.last().op,'state');assert.equal(late.last().toName,'Игрок 4');
  c.close();assert.equal(a.last().op,'start');
  d.send({t:'return'});assert.equal(a.last().reason,'leave');tick(63000);
  assert.equal(late.events('end').length,1);assert(!d.events('end').length);
});

test('Duel | one pair on every HQ map, ordinary activities remain open to spectators',t=>{
  const {a,b,c,start,reset}=room(t);
  for(const map of ['town','market','dust','maze']){
    a.send({t:'travel',map});reset();
    start();
    c.duel('invite',{to:'H'});c.duel('accept');c.act('quick');
    a.send({t:'chess',op:'join'});
    assert(!a.packet('chess')?.table);
    c.send({t:'chess',op:'join'});
    assert.deepEqual(a.packet('chess').table.players.map(p=>p.seat),['G2']);
    c.send({t:'chess',op:'leave'});
    assert.equal(c.last().op,'start');
    b.duel('cancel');assert.equal(c.last().reason,'cancel');
  }
  a.send({t:'travel',map:'town'});
  a.pose(2.6,0,0,11.965);b.pose(1.43,Math.PI,0,11.965);start();
  a.send({t:'sit',id:'desk1'});b.send({t:'carry',id:'desk1'});
  assert(!c.packet('placeState'));
  assert.equal(c.last().op,'start');
  a.close();assert.equal(c.last().reason,'leave');
  assert.equal(b.packet('home').seat,'H');
});

test('Duel | 18.7 combos: a series lands only in rhythm',t=>{
  const {a,tick,start}=room(t);
  start();tick(3000);
  const hit=()=>a.events('state').at(-1).hit;
  a.act('quick');tick(1300);a.act('quick');tick(1300);a.act('heavy');
  assert.equal(hit().combo,undefined);assert.equal(hit().damage,19);
  tick(1000);a.act('quick');tick(400);a.act('quick');tick(400);a.act('heavy');
  assert.equal(hit().combo,'Серия');assert.equal(hit().damage,19+10);
  assert.equal(a.last().hp.G1,100-37-47);
});

test('Duel | 18.7 combos: sweep and finisher through a guard, clinch and throw',t=>{
  const {a,b,tick,start}=room(t);
  start();tick(3000);
  const hit=()=>a.events('state').at(-1).hit;
  // The sweep puts the opponent down: the upper lands through a raised guard.
  a.act('low');b.act('block');tick(650);a.act('upper');
  assert.equal(hit().combo,'Подсечка и добивание');assert.equal(hit().blocked,false);
  assert.equal(hit().damage,22+12);
  // A clinch ignores the block; the throw needs it to have landed.
  tick(1200);b.act('block');a.act('grab');
  assert.equal(hit().blocked,false);assert.equal(hit().damage,4);
  tick(700);a.act('heavy');
  assert.equal(hit().combo,'Захват и бросок');assert.equal(hit().damage,19+16);
  assert.equal(a.last().hp.G1,100-8-34-4-35);
});
