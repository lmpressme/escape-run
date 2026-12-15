'use strict';

const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const {randomBytes, createHash} = require('node:crypto');
const {spawn} = require('node:child_process');
const {once, on} = require('node:events');
const WebSocket = require('ws');

// A real but private Express process. No account, audio or task data from the tester.
let server, address;
before(async () => {
  server = spawn(process.execPath, [require.resolve('../server.js')], {
    env: {...process.env, HOST:'127.0.0.1', PORT:'0'}, stdio:['ignore','pipe','inherit']
  });
  const [line] = await once(server.stdout, 'data', {signal:AbortSignal.timeout(8000)});
  address = String(line).match(/127\.0\.0\.1:\d+/)[0];
});

after(async () => {
  if (server?.exitCode === null && server.kill()) {
    await once(server,'exit',{signal:AbortSignal.timeout(6000)});
  }
});

const keyOf = () => randomBytes(32).toString('hex');
const idOf = key => createHash('sha256').update(key).digest('hex').slice(0,12);
const options = {timeout:9000};

async function socket(t, name, fields={}) {
  const ws = new WebSocket('ws://' + address + '/hq',{origin:'http://' + address});
  t.after(() => ws.terminate());
  const stream = on(ws,'message',{close:['close'],signal:t.signal});
  const player = {
    name,
    send: packet => ws.send(JSON.stringify(packet)),
    close: () => ws.close(),
    closed: new Promise(resolve => ws.once('close',resolve)),
    // Read in wire order, so duplicates or unexpected messages fail the next assertion.
    async read(type) {
      const {value,done} = await stream.next();
      assert.ok(!done,name + ' disconnected before ' + type);
      const data = JSON.parse(value[0].toString());
      assert.equal(data.t,type,name + ' expected ' + type + ', got ' + data.t);
      return data;
    }
  };
  await once(ws,'open',{signal:t.signal});
  player.key = fields.key ?? keyOf();
  player.send(fields.t==='bridge'?fields:{t:'hi',key:player.key,name,...fields});
  return player;
}

async function arrive(t, name, fields={}) {
  const p = await socket(t,name,fields);
  p.id = idOf(p.key);
  const home = p.home = await p.read('home');
  assert.equal(home.owner,p.id);
  assert.equal(home.seat,'H');
  assert.match(home.code,/^[a-f0-9]{8}$/);
  const {members} = await p.read('roster');
  assert.deepEqual(members.map(m=>m.id),[p.id]);
  p.profile=members[0];
  p.contacts=(await p.read('online')).ids;
  return p;
}

async function join(host, guest, others=[]) {
  guest.send({t:'join',code:host.home.code});
  const house = await guest.read('home');
  assert.equal(house.owner,host.id);
  assert.equal(house.code,host.home.code);
  const members=[host,...others,guest];
  const roster=await host.read('roster');
  assert.deepEqual(roster.members.map(m=>m.id),members.map(p=>p.id));
  assert.equal(new Set(roster.members.map(m=>m.seat)).size,members.length);
  assert.equal(roster.members.at(-1).seat,house.seat);
  for(const p of members.slice(1)) assert.deepEqual(await p.read('roster'),roster);
  return house;
}

test('HQ | identity, private fields, duplicate connection and reconnect',options,async t=>{
  const invalid=await socket(t,'Гость',{key:'invalid'});
  assert.equal(await invalid.closed,1008);
  const a=await arrive(t,'Ира',{level:5,look:1,pin:'1234',private:['Черновик']});
  assert.deepEqual(a.profile,{id:a.id,name:'Ира',level:5,look:1,seat:'H',voice:1});
  const duplicate=await socket(t,'Лишний',{key:a.key});
  await duplicate.read('duplicate');
  assert.equal(await duplicate.closed,1008);
  const b=await arrive(t,'Антон');
  await join(a,b);
  a.close();
  await b.read('notice');
  assert.equal((await b.read('home')).owner,b.id);
  assert.deepEqual((await b.read('roster')).members,[b.profile]);
  b.send({t:'join',code:a.home.code});
  await b.read('notice');
  const again=await arrive(t,'Ира',{key:a.key});
  assert.equal(again.id,a.id);
});

test('HQ | consent, mutual presence, invitations and removing a friend',options,async t=>{
  const a=await arrive(t,'Ира');
  const b=await arrive(t,'Дима');
  // A forged acceptance and an invitation before the request must do nothing.
  a.send({t:'accept',id:b.id});
  a.send({t:'invite',id:b.id});
  a.send({t:'ask',id:b.id});
  assert.deepEqual((await b.read('ask')).who,a.profile);
  await a.read('notice');
  b.send({t:'accept',id:a.id});
  assert.deepEqual((await a.read('friend')).who,b.profile);
  assert.deepEqual((await b.read('friend')).who,a.profile);
  assert.deepEqual((await a.read('online')).ids,[b.id]);
  assert.deepEqual((await b.read('online')).ids,[a.id]);
  b.close();
  assert.deepEqual((await a.read('online')).ids,[]);
  const back=await arrive(t,'Дима',{key:b.key,friends:[a.id]});
  assert.deepEqual(back.contacts,[a.id]);
  assert.deepEqual((await a.read('online')).ids,[b.id]);
  a.send({t:'invite',id:b.id});
  assert.deepEqual(await back.read('invite'),{t:'invite',who:a.profile,code:a.home.code});
  await a.read('notice');
  await join(a,back);
  back.send({t:'remove',id:a.id});
  assert.equal((await a.read('remove')).id,b.id);
  for(const p of [a,back])assert.deepEqual((await p.read('online')).ids,[]);
  a.send({t:'invite',id:b.id});
  a.send({t:'look',look:2,level:3});
  for (const p of [a,back]) assert.equal((await p.read('roster')).members[0].level,3);
});

test('HQ | removing a contact cancels pending requests in both directions',options,async t=>{
  const a=await arrive(t,'Ира'),b=await arrive(t,'Дима');
  for(const [p,q] of [[a,b],[b,a]]){
    p.send({t:'ask',id:q.id});
    await p.read('notice');
    await q.read('ask');
  }
  a.send({t:'remove',id:b.id});
  await b.read('remove');
  for(const [p,q] of [[a,b],[b,a]]){
    assert.deepEqual((await p.read('online')).ids,[]);
    p.send({t:'accept',id:q.id});
    p.send({t:'look',look:1});
    await p.read('roster');
  }
});

const connectBridge=(t,channel)=>socket(t,'Мост',{t:'bridge',channel});
const envelope=(t,n,size=17)=>({
  t,iv:Buffer.alloc(12,n).toString('base64'),data:Buffer.alloc(size,n).toString('base64')
});
async function status(p,connected){
  assert.deepEqual(await p.read('sync'),{t:'sync',connected});
}
async function watch(p,channel,connected){
  p.send({t:'watch',channel});
  await status(p,connected);
}

test('HQ | bridge registration, private snapshots, unsubscribe and no cache after disconnect',options,async t=>{
  const channel=keyOf(),a=await arrive(t,'Ира'),b=await arrive(t,'Дима'),c=await arrive(t,'Аня');
  await join(a,c);
  await watch(a,channel,false);
  for(const invalid of ['',channel.slice(1),'x'.repeat(64)]){
    assert.equal(await (await connectBridge(t,invalid)).closed,1008);
  }
  const bridge=await connectBridge(t,channel);
  await status(a,true);
  assert.equal(await (await connectBridge(t,channel)).closed,1008);
  const first=envelope('snapshot',1),last=envelope('snapshot',2),fresh=envelope('snapshot',3);
  bridge.send({...first,title:'Личное',channel});
  assert.deepEqual(await a.read('snapshot'),first);
  bridge.send(last);
  assert.deepEqual(await a.read('snapshot'),last);
  await watch(b,channel,true);
  assert.deepEqual(await b.read('snapshot'),last);
  bridge.send(fresh);
  for(const p of [a,b])assert.deepEqual(await p.read('snapshot'),fresh);
  await watch(b,'',false);
  bridge.send(first);
  assert.deepEqual(await a.read('snapshot'),first);
  bridge.close();
  await status(a,false);
  const next=await connectBridge(t,channel);
  await status(a,true);
  await watch(b,channel,true);
  next.send(last);
  for(const p of [a,b])assert.deepEqual(await p.read('snapshot'),last);
  // Same-house peers without this channel see neither cached nor live updates.
  c.send({t:'look',look:2});
  await c.read('roster');
});

test('HQ | channel isolation, no injected fields, refresh throttling and switching channels',options,async t=>{
  const x=keyOf(),y=keyOf(),a=await arrive(t,'Аня'),b=await arrive(t,'Федя');
  await watch(a,x,false);
  await watch(b,y,false);
  const left=await connectBridge(t,x),right=await connectBridge(t,y);
  await status(a,true);
  await status(b,true);
  const mark=envelope('mark',6),snapshot=envelope('snapshot',5);
  a.send({t:'refresh',channel:y,name:'Скрыто'});
  a.send({t:'refresh'});
  a.send({...mark,channel:y,name:'Скрыто'});
  assert.deepEqual(await left.read('refresh'),{t:'refresh'});
  assert.deepEqual(await left.read('mark'),mark);
  b.send({...mark,data:'*'.repeat(24)});
  b.send({...mark,iv:'a'.repeat(15)});
  b.send(mark);
  assert.deepEqual(await right.read('mark'),mark);
  a.send({...snapshot,channel:y});
  left.send({...snapshot,channel:y});
  assert.deepEqual(await a.read('snapshot'),snapshot);
  await watch(a,y,true);
  left.close();
  await left.closed;
  const updated=envelope('snapshot',8);
  right.send(updated);
  for(const p of [a,b])assert.deepEqual(await p.read('snapshot'),updated);
  a.send({...mark,channel:x});
  assert.deepEqual(await right.read('mark'),mark);
  await watch(a,'',false);
  a.send({...mark,channel:y});
  await watch(a,y,true);
  assert.deepEqual(await a.read('snapshot'),updated);
  const changed=envelope('mark',9);
  a.send(changed);
  assert.deepEqual(await right.read('mark'),changed);
});

test('HQ | only bridge snapshots with a valid IV and bounded Base64 reach a watcher',options,async t=>{
  const channel=keyOf(),a=await arrive(t,'Ира'),packet=envelope('snapshot',1);
  await watch(a,channel,false);
  const bridge=await connectBridge(t,channel);
  await status(a,true);
  for(const iv of [null,'a'.repeat(17),' '.repeat(16)])bridge.send({...packet,iv});
  for(const data of [0,'/word','='.repeat(24),'a'.repeat(20),'a'.repeat(25),'a'.repeat(64028)]){
    bridge.send({...packet,data});
  }
  a.send(packet);
  bridge.send({t:'hi',key:keyOf(),name:'Нельзя'});
  bridge.send({t:'task',op:'create',title:'Лишнее'});
  const limit=envelope('snapshot',2,48018);
  assert.equal(limit.data.length,64024);
  bridge.send(limit);
  assert.deepEqual(await a.read('snapshot'),limit);
  const b=await arrive(t,'Тома');
  await watch(b,channel,true);
  assert.deepEqual(await b.read('snapshot'),limit);
  a.close();
  await a.closed;
  const back=await arrive(t,'Ира',{key:a.key});
  assert.deepEqual(back.home.board,[]);
  bridge.send(packet);
  assert.deepEqual(await b.read('snapshot'),packet);
  await watch(back,channel,true);
  assert.deepEqual(await back.read('snapshot'),packet);
});

test('HQ | shared task permissions, handoff, completion and exactly one award per participant',options,async t=>{
  const a=await arrive(t,'Ира'),b=await arrive(t,'Дима'),c=await arrive(t,'Ася');
  await join(a,b);
  await join(a,c,[b]);
  const send=(p,op,data={})=>p.send({t:'task',op,...data});
  async function board(){
    const packet=await a.read('board');
    for(const p of [b,c])assert.deepEqual(await p.read('board'),packet);
    return packet.board;
  }
  send(b,'create',{title:'  Снять\n видео  ',assignee:a.id,author:c.id,by:'Подмена',done:true,pin:'1234'});
  const [{id,...item}]=await board();
  assert.match(id,/^[0-9a-f]{20}$/);
  assert.deepEqual(item,{title:'Снять видео',author:b.id,by:b.name,crew:[a.id],done:false});
  for(const op of ['assign','delete','done']){
    send(c,op,{id,assignee:c.id});
    await c.read('notice');
  }
  send(a,'assign',{id,assignee:b.id});
  assert.deepEqual((await board())[0].crew,[b.id]);
  send(b,'release',{id});
  assert.deepEqual((await board())[0].crew,[]);
  for(const p of [a,b]){send(p,'take',{id});await board()}
  send(a,'done',{id});
  send(b,'done',{id});
  for(const p of [a,b])assert.deepEqual(await p.read('award'),{t:'award',id});
  assert.deepEqual(await board(),[{...item,id,crew:[a.id,b.id],done:true}]);
  send(b,'create',{title:'Новый монтаж'});
  const [open]=await board();
  send(a,'clear');
  assert.deepEqual(await board(),[open]);
  send(b,'delete',{id:open.id});
  assert.deepEqual(await board(),[]);
});

test('HQ | private lists stay separate and the visitor returns with their own saved board',options,async t=>{
  const key=keyOf(),author=idOf(key),task={id:'f'.repeat(20),author,title:'Смета',crew:[author],by:'Дима',done:false};
  const a=await arrive(t,'Ира'),b=await arrive(t,'Дима',{key,board:[
    {...task,crew:[author,author,'?'],privateNotes:'test note'},task,{id:'wrong'}
  ]});
  assert.deepEqual(b.home.board,[task]);
  const c=await arrive(t,'Нина');
  assert.deepEqual((await join(a,b)).board,[]);
  a.send({t:'task',op:'create',title:'Общий план',notes:'test note'});
  const shared=await a.read('board');
  assert.deepEqual(await b.read('board'),shared);
  assert.equal(shared.board.length,1);
  b.send({t:'pose',activity:'work',title:task.title,left:20,x:1,z:-2,h:0,yaw:2,seat:'H'});
  assert.deepEqual(await a.read('pose'),{t:'pose',seat:'G1',activity:'work',left:20,x:1,z:-2,h:0,yaw:2});
  b.send({t:'return'});
  assert.deepEqual((await b.read('home')).board,[task]);
  assert.deepEqual((await b.read('roster')).members,[b.profile]);
  assert.deepEqual((await a.read('roster')).members,[a.profile]);
  b.send({t:'task',op:'done',id:task.id});
  await b.read('award');
  assert.deepEqual((await b.read('board')).board,[{...task,done:true}]);
  assert.deepEqual((await join(a,c)).board,shared.board);
});

test('HQ | six distinct seats, a full house, return and replacement',options,async t=>{
  const a=await arrive(t,'Ира'),guests=[];
  for(let i=1;i<=5;i++){
    const p=await arrive(t,'Гость '+i);
    assert.equal((await join(a,p,guests)).seat,'G'+i);
    guests.push(p);
  }
  const extra=await arrive(t,'Запасной');
  extra.send({t:'join',code:a.home.code});
  await extra.read('notice');
  a.send({t:'join',code:extra.home.code});
  await a.read('notice');
  const [left]=guests.splice(2,1);
  left.close();
  for(const p of [a,...guests]) assert.equal((await p.read('roster')).members.length,5);
  assert.equal((await join(a,extra,guests)).seat,'G3');
});

test('HQ | co-op pairs, late join, win, replay and board isolation',options,async t=>{
  const a=await arrive(t,'Ира'),b=await arrive(t,'Дима');
  await join(a,b);
  const players=[a,b];
  async function play(p,action) {
    p.send({t:'pairs',action});
    const packet=await a.read('pairs');
    for(const q of players.slice(1))assert.deepEqual(await q.read('pairs'),packet);
    return packet.pairs;
  }
  let state=await play(a,{type:'pick',index:0});
  assert.deepEqual(state.open,[0]);
  const c=await arrive(t,'Нина');
  assert.deepEqual((await join(a,c,[b])).pairs,state);
  players.push(c);
  const deck=state.deck;
  assert.deepEqual([...deck].sort(),[0,0,1,1,2,2,3,3,4,4,5,5]);
  b.send({t:'pairs',action:{type:'new'}});
  state=await play(b,{type:'pick',index:deck.lastIndexOf(deck[0])});
  assert.equal(state.found,1);assert.equal(state.by,b.name);
  for(let i=0;i<6;i++){
    if(i===deck[0])continue;
    await play(a,{type:'pick',index:deck.indexOf(i)});
    state=await play(c,{type:'pick',index:deck.lastIndexOf(i)});
  }
  assert.ok(state.done);
  assert.equal(state.found,6);
  assert.equal(state.moves,6);
  assert.equal(state.score,975);
  state=await play(b,{type:'new',round:state.round});
  assert.equal(state.found,0);assert.equal(state.score,0);
  c.send({t:'return'});
  assert.equal((await c.read('home')).pairs,null);
});
