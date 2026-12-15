'use strict';
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const {randomBytes,createHash}=require('node:crypto');
const {once,on}=require('node:events');
const {spawn}=require('node:child_process');
const WebSocket=require('ws');
const limits={timeout:10000};
const key=()=>randomBytes(32).toString('hex');
const idOf=k=>createHash('sha256').update(k).digest('hex').slice(0,12);
let server,addr;

before(async()=>{
  server=spawn(process.execPath,[require.resolve('../server.js')],{
    env:{...process.env,HOST:'127.0.0.1',PORT:'0'},stdio:['ignore','pipe','inherit']
  });
  const [line]=await Promise.race([
    once(server.stdout,'data',{signal:AbortSignal.timeout(8000)}),
    once(server,'exit').then(()=>{throw Error('Club server exited before listening')})
  ]);
  addr=String(line).match(/127\.0\.0\.1:\d+/)[0];
});
after(async()=>{
  if(server?.exitCode===null&&server.kill())await once(server,'exit',{signal:AbortSignal.timeout(6000)});
});

function one(events,type){
  const matches=events.filter(m=>m.t===type);
  assert.equal(matches.length,1,'Expected one '+type+', received '+events.map(m=>m.t).join(', '));
  return matches[0];
}
async function enter(t,name,k=key(),friends=[]){
  const ws=new WebSocket('ws://'+addr+'/hq',{origin:'http://'+addr});
  t.after(()=>ws.terminate());
  const stream=on(ws,'message',{signal:t.signal,close:['close']});
  await once(ws,'open',{signal:t.signal});
  const send=m=>ws.send(JSON.stringify(m));
  // A watch acknowledgement is a per-client ordering barrier, so a refused
  // request never depends on waiting an arbitrary number of milliseconds.
  async function read(){
    send({t:'watch',channel:''});
    const events=[];
    for(;;){
      const {value,done}=await stream.next();
      assert.ok(!done,'Early disconnect for '+name);
      const m=JSON.parse(value[0].toString());
      if(m.t==='sync')return events;
      events.push(m);
    }
  }
  send({t:'hi',club:true,key:k,name,friends,layout:[]});
  const events=await read(),home=one(events,'home'),id=idOf(k);
  assert.equal(home.owner,id);assert.equal(home.seat,'H');
  assert.equal(home.club.play,'lobby');assert.equal(home.club.choice,'hq');assert.equal(home.club.map,'town');
  assert.equal(typeof home.club.night,'boolean');
  assert.deepEqual(home.club.layout.map(q=>q.id).sort(),['desk1','desk2','desk3','desk4','desk5','desk6']);
  assert.deepEqual(home.club.locks,{});assert.deepEqual(home.club.spots,{});
  assert.deepEqual(one(events,'roster').members.map(q=>q.id),[id]);one(events,'online');
  return {send,read,home,id,ws};
}

// Read the sender first. By the time its barrier returns, packets for every
// other seat are already queued on the server, including rejected no-ops.
async function action(players,who,...messages){
  const sender=players[who];
  messages.forEach(sender.send);
  const first=await sender.read();
  return Promise.all(players.map(p=>p===sender?first:p.read()));
}
async function join(players,p,code=players[0].home.code){
  players.push(p);
  const chat=await action(players,players.length-1,{t:'join',code});
  const home=one(chat.at(-1),'home');
  assert.equal(home.owner,players[0].id);assert.equal(home.code,code);
  assert.equal(home.club.play,'lobby');
  for(const events of chat){
    const people=one(events,'roster').members;
    assert.deepEqual(people.map(q=>q.id),players.map(q=>q.id));
    assert.equal(new Set(people.map(q=>q.seat)).size,players.length);
    assert.equal(people.at(-1).seat,home.seat);
  }
}
async function pair(t){
  const room=[await enter(t,'Владелец')];
  await join(room,await enter(t,'Гость'));
  return room;
}
async function stage(players,play){
  const chat=await action(players,0,{t:play==='lobby'?'back':'launch'});
  const clubs=chat.map(events=>one(events,'stage').club);
  for(const club of clubs){
    assert.equal(club.play,play);
    assert.equal(typeof club.night,'boolean');
    assert.deepEqual(club.layout,clubs[0].layout);
    assert.deepEqual(club.spots,{});assert.deepEqual(club.locks,{});
  }
  return clubs[0];
}
const position=(h=0,x=11.965,z=2)=>({t:'pose',x,z,h,yaw:0});
async function near(players){
  for(let i=0;i<players.length;i++)await action(players,i,position());
}
function expectNo(chat,...types){
  for(const m of chat.flat())assert.ok(!types.includes(m.t),'Unexpected '+m.t);
}
function placement(chat,spots,locks){
  const views=chat.map(events=>one(events,'placeState'));
  for(const v of views){
    assert.deepEqual(v.spots,spots);assert.deepEqual(v.locks,locks);
    assert.deepEqual(v.layout,views[0].layout);
  }
  return views[0].layout;
}
function noChange(chat,spots,locks,layout){
  for(const m of chat.flat())if(m.t==='placeState'){
    assert.deepEqual(m.spots,spots);assert.deepEqual(m.locks,locks);assert.deepEqual(m.layout,layout);
  }
}
const desk=t=>({t,id:'desk1'});
// Directly above desk 1 is a bathtub. Use the clear floor and
// standing position from the western upstairs bedroom.
const upstairs={t:'place',pose:{id:'desk1',x:-9.5,y:5,z:-6.5,r:0}};
const bedroom=()=>position(5,-9.5,-4.6);

test('Club | friends join by invitation and only owner controls launch and return',limits,async t=>{
  const a=key(),b=key();
  const host=await enter(t,'Лера',a,[idOf(b)]),guest=await enter(t,'Петя',b,[idOf(a)]);
  const room=[host];
  const invitation=await action([host,guest],0,{t:'invite',id:guest.id});
  const invite=one(invitation[1],'invite');
  assert.equal(invite.who.id,host.id);
  await join(room,guest,invite.code);
  const denied=await action(room,1,{t:'choose',mode:'spy',map:'maze'},{t:'launch'});
  expectNo(denied,'choice','stage');
  await stage(room,'hq');
  expectNo(await action(room,1,{t:'back'}),'stage');
  await stage(room,'lobby');
});

for(const [mode,map] of [['spy','market'],['chase','dust'],['story','town']]){
  test('Club | '+mode+' selection, launch, owner-only dispatch and return',limits,async t=>{
    const room=await pair(t);
    const chat=await action(room,0,{t:'choose',mode,map});
    for(const events of chat){
      const choice=one(events,'choice');
      assert.equal(choice.choice,mode);assert.equal(choice.map,map);
    }
    const launched=await stage(room,mode);
    assert.equal(launched.choice,mode);assert.equal(launched.map,map);
    expectNo(await action(room,1,{t:'dispatch',code:'9876'}),'dispatch');
    const sent=await action(room,0,{t:'dispatch',code:'1234'});
    expectNo([sent[0]],'dispatch');
    assert.equal(one(sent[1],'dispatch').code,'1234');
    await stage(room,'lobby');
  });
}

test('Club | story cannot launch with three people, other modes still work',limits,async t=>{
  const room=await pair(t);
  await join(room,await enter(t,'Третий'));
  const chosen=await action(room,0,{t:'choose',mode:'story',map:'town'});
  if(chosen[0].some(m=>m.t==='choice'&&m.choice==='story')){
    expectNo(await action(room,0,{t:'launch'}),'stage','dispatch');
  }else expectNo(chosen,'stage','dispatch');
  await action(room,0,{t:'choose',mode:'chase',map:'maze'});
  await stage(room,'chase');
  const sent=await action(room,0,{t:'dispatch',code:'1234'});
  for(const events of sent.slice(1))assert.equal(one(events,'dispatch').code,'1234');
});

test('Club | seated and carried desks are exclusive, owner can move upstairs and release',limits,async t=>{
  const room=await pair(t),base=await stage(room,'hq');
  await near(room);
  const seated={H:'desk1'},held={desk1:'H'};
  placement(await action(room,0,position(),desk('sit')),seated,{});
  noChange(await action(room,1,position(),desk('sit'),desk('carry')),seated,{},base.layout);
  placement(await action(room,0,position(),{t:'rise'}),{},{});
  placement(await action(room,0,position(),desk('carry')),{},held);
  noChange(await action(room,1,position(),desk('sit'),desk('carry'),upstairs,{t:'drop'}),{},held,base.layout);
  const layout=placement(await action(room,0,bedroom(),upstairs),{},{});
  const moved=layout.find(q=>q.id==='desk1');
  assert.equal(moved.y,5);
  assert.ok(Math.abs(moved.x-upstairs.pose.x)<.01&&Math.abs(moved.z-upstairs.pose.z)<.01);
  assert.deepEqual(layout.find(q=>q.id==='desk2'),base.layout.find(q=>q.id==='desk2'));
  noChange(await action(room,1,position(0),desk('sit')),{},{},layout);
  placement(await action(room,0,bedroom(),desk('carry')),{},{desk1:'H'});
  const afterDrop=placement(await action(room,0,bedroom(),{t:'drop'}),{},{});
  assert.deepEqual(afterDrop,layout);
});

test('Club | simultaneous seating resolves to one winner and releases cleanly',limits,async t=>{
  const room=await pair(t);await stage(room,'hq');await near(room);
  for(const p of room){p.send(position());p.send(desk('sit'))}
  const first=await Promise.all(room.map(p=>p.read()));
  const tail=await Promise.all(room.map(p=>p.read()));
  let winner;
  for(let i=0;i<room.length;i++){
    const states=first[i].concat(tail[i]).filter(m=>m.t==='placeState');
    assert.ok(states.length>=1);
    for(const state of states){
      const seats=Object.keys(state.spots);
      assert.equal(seats.length,1);assert.ok(['H','G1'].includes(seats[0]));
      winner??=seats[0];assert.equal(seats[0],winner);
      assert.equal(state.spots[winner],'desk1');assert.deepEqual(state.locks,{});
    }
  }
  const owner=winner==='H'?0:1;
  placement(await action(room,owner,position(),{t:'rise'}),{},{});
  placement(await action(room,1-owner,position(),desk('sit')),{[owner?'H':'G1']:'desk1'},{});
  await stage(room,'lobby');
});

test('Club | a guest leaving a seat does not block the host',limits,async t=>{
  const room=await pair(t);
  await stage(room,'hq');await near(room);
  placement(await action(room,1,position(),desk('sit')),{G1:'desk1'},{});
  const guest=room.pop();
  guest.send({t:'return'});
  const own=one(await guest.read(),'home');
  assert.equal(own.owner,guest.id);assert.equal(own.club.play,'lobby');
  const hostChanges=await room[0].read();
  assert.deepEqual(one(hostChanges,'roster').members.map(p=>p.id),[room[0].id]);
  placement(await action(room,0,position(),desk('sit')),{H:'desk1'},{});
});

test('Club | proximity and seat identity for the playful tap',limits,async t=>{
  const room=await pair(t);await stage(room,'hq');
  await action(room,1,position(0,-7,-6));
  const tap={t:'bonk',to:'G1',seat:'G1'};
  expectNo(await action(room,0,position(),tap),'bonk');
  await action(room,1,position());
  for(const messages of await action(room,0,position(),tap)){
    const hit=one(messages,'bonk');
    assert.equal(hit.seat,'H');assert.equal(hit.to,'G1');
  }
});

const chessCmd=(op,data={})=>({t:'chess',op,...data});
function chessTables(chat){
  const views=chat.map(messages=>one(messages,'chess').table);
  for(const v of views){
    assert.deepEqual(v?.board,views[0]?.board);assert.deepEqual(v?.players,views[0]?.players);
    assert.deepEqual(v?.history,views[0]?.history);assert.equal(v?.actor,views[0]?.actor);
    assert.equal(v?.rev,views[0]?.rev);assert.equal(v?.phase,views[0]?.phase);
  }
  return views;
}
async function openChess(t,observer=false){
  const room=await pair(t);
  if(observer)await join(room,await enter(t,'Зритель'));
  expectNo(await action(room,0,chessCmd('join')),'chess');
  await stage(room,'hq');
  const lobby=chessTables(await action(room,0,chessCmd('join')));
  assert.equal(lobby[0].phase,'lobby');assert.ok(lobby[1].actions.some(a=>a.op==='join'));
  expectNo(await action(room,0,chessCmd('start')),'chess');
  const full=chessTables(await action(room,1,chessCmd('join')));
  assert.deepEqual(full[0].players.map(p=>p.color),['w','b']);
  assert.ok(full[0].actions.some(a=>a.op==='start'));
  expectNo(await action(room,1,chessCmd('start')),'chess');
  const playing=chessTables(await action(room,0,chessCmd('start')));
  assert.equal(playing[0].actor,'H');assert.equal(playing[0].legal.length,20);
  assert.equal(playing[1].legal.length,0);assert.equal(playing[0].board.e8,'bk');
  return room;
}
const chessMove=s=>chessCmd('move',{from:s.slice(0,2),to:s.slice(2,4),promotion:s[4]});
async function chessSequence(room,sequence,white=0){
  let last;
  for(const [i,s] of sequence.split(' ').entries())
    last=chessTables(await action(room,i%2?1-white:white,chessMove(s)));
  return last;
}
test('Club | chess spectators, illegal moves, checkmate, swapped rematch and resignation',limits,async t=>{
  const room=await openChess(t,true);
  const watch=await action(room,2,chessCmd('watch'));
  expectNo(watch.slice(0,2),'chess');
  const spectator=one(watch[2],'chess').table;
  assert.deepEqual(spectator.actions,[]);assert.deepEqual(spectator.legal,[]);
  assert.equal(spectator.board.e2,'wp');
  expectNo(await action(room,2,chessCmd('join'),chessMove('e2e4'),chessCmd('resign')),'chess');
  expectNo(await action(room,1,chessMove('e7e5')),'chess');
  expectNo(await action(room,0,chessMove('e2e5'),chessMove('e2e4q')),'chess');
  const [mate]=await chessSequence(room,'f2f3 e7e5 g2g4 d8h4');
  assert.equal(mate.phase,'end');assert.equal(mate.check,'e1');assert.equal(mate.actor,'');
  assert.deepEqual(mate.history,['f3','e5','g4','Qh4#']);
  assert.deepEqual(mate.last,{from:'d8',to:'h4'});assert.deepEqual(mate.legal,[]);
  expectNo(await action(room,1,chessCmd('resign'),chessCmd('next'),chessMove('d8h4')),'chess');
  const again=chessTables(await action(room,0,chessCmd('next')));
  assert.equal(again[0].actor,'G1');assert.equal(again[1].legal.length,20);
  assert.deepEqual(again[1].history,[]);assert.equal(again[1].check,'');assert.equal(again[1].last,null);
  assert.equal(again[0].players[0].color,'b');
  const stale=await action(room,1,{...chessMove('e2e4'),rev:mate.rev});
  assert.deepEqual(one(stale[1],'chess').table.history,[]);expectNo([stale[0],stale[2]],'chess');
  await chessSequence(room,'e2e4',1);
  const end=chessTables(await action(room,0,chessCmd('resign')));
  assert.equal(end[0].phase,'end');assert.ok(end[0].message.includes('Гость'));
  expectNo(await action(room,0,chessCmd('resign'),chessCmd('draw')),'chess');
});

test('Club | chess castling, draw offer, rejection, agreement and en passant',limits,async t=>{
  const room=await openChess(t);
  const [castle]=await chessSequence(room,'e2e4 e7e5 g1f3 b8c6 f1c4 g8f6 e1g1');
  assert.equal(castle.board.g1,'wk');assert.equal(castle.board.f1,'wr');
  assert.equal(castle.board.h1,undefined);assert.equal(castle.board.e1,undefined);
  assert.equal(castle.history.at(-1),'O-O');
  const offer=chessTables(await action(room,0,chessCmd('draw')));
  assert.ok(offer[1].actions.some(a=>a.op==='decline'));
  expectNo(await action(room,0,chessCmd('draw'),chessCmd('decline')),'chess');
  assert.equal(chessTables(await action(room,1,chessCmd('decline')))[0].phase,'play');
  await action(room,1,chessCmd('draw'));
  const [draw]=chessTables(await action(room,0,chessCmd('draw')));
  assert.equal(draw.phase,'end');assert.match(draw.message,/ничья/i);
  await action(room,0,chessCmd('next'));
  const [capture]=await chessSequence(room,'e2e4 a7a6 e4e5 d7d5 e5d6',1);
  assert.equal(capture.board.d6,'wp');assert.equal(capture.board.d5,undefined);
  assert.equal(capture.history.at(-1),'exd6');
});

test('Club | chess underpromotion, player departure and spectator taking the vacant chair',limits,async t=>{
  const room=await openChess(t,true);
  const [ahead]=await chessSequence(room,'a2a4 h7h5 a4a5 h5h4 a5a6 h4h3 a6b7 h3g2');
  assert.deepEqual(ahead.legal.filter(m=>m.from==='b7'&&m.to==='a8').map(m=>m.promotion).sort(),['b','n','q','r']);
  expectNo(await action(room,0,chessMove('b7a8k')),'chess');
  const [promoted]=await chessSequence(room,'b7a8n');
  assert.equal(promoted.board.a8,'wn');assert.equal(promoted.board.b7,undefined);
  const [lobby]=chessTables(await action(room,0,chessCmd('leave')));
  assert.equal(lobby.phase,'lobby');assert.deepEqual(lobby.history,[]);
  assert.equal(lobby.owner,'G1');assert.equal(lobby.players.length,1);
  const [filled]=chessTables(await action(room,2,chessCmd('join')));
  assert.deepEqual(filled.players.map(q=>q.seat),['G1','G2']);
  const chat=await action(room,1,chessCmd('start'));
  assert.equal(chessTables(chat)[1].actor,'G1');
  const guest=room.pop();guest.send({t:'return'});await guest.read();
  const reset=chessTables(await Promise.all(room.map(q=>q.read())));
  assert.equal(reset[0].phase,'lobby');assert.equal(reset[0].players.length,1);
  assert.equal(chessTables(await action(room,1,chessCmd('leave')))[0],null);
});

test('Club | chess threefold repetition ends play and switching modes clears the table',limits,async t=>{
  const room=await openChess(t);
  const [end]=await chessSequence(room,'g1f3 g8f6 f3g1 f6g8 g1f3 g8f6 f3g1 f6g8');
  assert.equal(end.phase,'end');assert.match(end.message,/ничья/i);
  await stage(room,'lobby');await stage(room,'hq');
  const empty=await action(room,1,chessCmd('watch'));
  assert.equal(one(empty[1],'chess').table,null);expectNo([empty[0]],'chess');
});

// The card engine is tested in-process with seeded decks and again over the
// same real WebSocket connection used by the lobby.
function cardFixture(n=3,seed=100){
  const fs=require('node:fs'),path=require('node:path');
  const build=path.join(__dirname,'../server.js');
  const text=fs.readFileSync(fs.existsSync(build)?build:path.join(__dirname,'durak.js'),'utf8');
  const src=text.split('// BEGIN CLUB DURAK')[1].split('// END CLUB DURAK')[0];
  const players=Array.from({length:n},(_,i)=>({name:'Участник '+i,seat:i?'G'+i:'H'}));
  const r={play:'hq',people:new Set(players)},wins=[],events=new Map();
  function send(p,m){if(m.t==='durak')events.set(p.seat,m.table)}
  const engine=new Function('require','send','bad','all','clubResult',src+
    '\nreturn {durak,durakLeave,durakReset,durakBroadcast};')(
    name=>{
      assert.equal(name,'node:crypto');
      return {randomInt:size=>Math.floor(((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296)*size)};
    },send,()=>{},(room,m)=>room.people.forEach(p=>send(p,m)),
    (room,game,winners)=>{assert.equal(room,r);assert.equal(game,'durak');wins.push(winners)});
  const act=(seat,op,card,rev)=>engine.durak(r,players.find(p=>p.seat===seat),{t:'durak',op,card,rev});
  for(const p of players)act(p.seat,'join');
  act('H','start');
  const give=(hands,stock=[],trump='AD')=>{
    const d=r.durak;
    hands.forEach((h,i)=>d.players[i].hand=h.split(' '));
    Object.assign(d,{stock:stock.slice(),trump,discard:36-stock.length-d.players.reduce((a,v)=>a+v.hand.length,0),
      actor:'H',attacker:'H',defender:'G1',limit:Math.min(6,d.players[1].hand.length)});
    engine.durakBroadcast(r);
  };
  const play=(seat,card)=>act(seat,'play',events.get(seat).hand.indexOf(card));
  return {events,players,act,play,give,wins,engine,r};
}

test('Club | Durak matches rank, suit and trump, rotates throws and refills defender last',()=>{
  const f=cardFixture(),{give,play,act,r,events}=f;
  give(['6S 10C JH JC QS AS','7S 8C AD KC KD 9D','7C 6H 9C 10S KH QC'],['8H','8S','8D','9S'],'9S');
  const d=r.durak,rev=d.rev;
  act('G2','play',0);act('H','take');act('H','pass');act('H','play',.1);act('H','play',-1);
  assert.equal(d.rev,rev);
  play('H','6S');assert.deepEqual(events.get('G1').legal,[0]);
  play('G1','AD');assert.equal(d.actor,'G1');assert.equal(d.pairs[0][1],null);
  play('G1','7S');assert.equal(d.actor,'G2');assert.deepEqual(events.get('G2').legal,[0,1]);
  act('G2','play',0,rev);assert.equal(d.actor,'G2');
  play('G2','7C');play('G1','8C');
  assert.equal(d.actor,'H');act('H','pass');act('G2','pass');
  assert.equal(d.actor,'G1');assert.equal(d.round,2);assert.equal(d.stock.length,0);
  assert.ok(events.get('H').hand.includes('8H'));assert.ok(events.get('G2').hand.includes('8S'));
  for(const c of ['8D','9S'])assert.ok(events.get('G1').hand.includes(c));
  assert.equal(d.pairs.length,0);
});

test('Club | Durak taking admits further throws only up to original hand size and skips the taker',()=>{
  const {give,play,act,r,events}=cardFixture();
  give(['6S 6H 9H','10S KD','6D 8C']);
  play('H','6S');
  assert.deepEqual(events.get('G1').legal,[0,1]);
  act('G1','take');
  assert.equal(events.get('G2').taking,true);assert.deepEqual(events.get('G2').legal,[0]);
  play('G2','6D');
  assert.equal(r.durak.round,2);assert.equal(r.durak.actor,'G2');
  assert.deepEqual(events.get('G1').hand.slice().sort(),['10S','6D','6S','KD']);
  assert.equal(events.get('H').hand.length,2);
  const second=cardFixture();
  second.give(['KS 6H','AS','KD 10C']);
  second.play('H','KS');second.play('G1','AS');
  const d=second.r.durak;
  assert.equal(d.players[1].out,true);assert.equal(d.actor,'G2');assert.equal(d.defender,'H');
  assert.equal(d.pairs.length,0);
});

test('Club | Durak draw, one-time result, rematch and table reset',()=>{
  const {give,play,act,wins,r,engine}=cardFixture(2);
  give(['6S','7S']);play('H','6S');play('G1','7S');
  assert.equal(r.durak.phase,'end');assert.equal(r.durak.draw,true);assert.deepEqual(wins,[[]]);
  act('G1','next');act('H','start');act('G1','play',0);
  assert.equal(r.durak.phase,'end');assert.equal(wins.length,1);
  act('H','next');assert.equal(r.durak.phase,'play');assert.equal(r.durak.stock.length,24);
  give(['6S','9C']);play('H','6S');act('G1','take');
  assert.equal(r.durak.phase,'end');assert.equal(r.durak.loser,'G1');
  assert.deepEqual(wins,[[],['H']]);
  engine.durakReset(r);assert.equal(r.durak,null);
});

test('Club | Durak deals and completes seeded games for two to six players without card loss',()=>{
  for(let n=2;n<=6;n++)for(const seed of [6,12,47]){
    const {r,events,act,wins}=cardFixture(n,seed);
    const d=r.durak;
    assert.equal(d.stock.length,36-n*6);
    if(n===6)assert.ok(d.players.at(-1).hand.includes(d.trump));
    else assert.equal(d.stock.at(-1),d.trump);
    let steps=0;
    for(;;){
      const known=[...d.stock,...d.players.flatMap(q=>q.hand),...d.pairs.flat().filter(Boolean)];
      assert.equal(known.length+d.discard,36);
      assert.equal(new Set(known).size,known.length);
      assert.ok(known.every(c=>/^(6|7|8|9|10|J|Q|K|A)[SHCD]$/.test(c)));
      if(d.phase==='end')break;
      assert.ok(++steps<1800,'Unresolved deal for '+n+' players, seed '+seed);
      assert.ok(d.pairs.length<=d.limit&&d.limit<=6);
      assert.notEqual(d.attacker,d.defender);
      const v=events.get(d.actor);
      assert.ok(v.hand.length>0);
      assert.equal(v.players.find(q=>q.seat===d.actor).out,false);
      for(const [seat,view] of events){
        if(seat!==d.actor)assert.equal(view.legal.length,0);
        assert.equal(view.players.some(q=>'hand' in q),false);
      }
      if(v.legal.length)act(d.actor,'play',v.legal[0],v.rev);
      else if(v.actions.some(a=>a.op==='take'))act(d.actor,'take');
      else{assert.ok(v.actions.some(a=>a.op==='pass'));act(d.actor,'pass')}
    }
    assert.equal(wins.length,1);assert.deepEqual(wins[0],d.winners);
    if(!d.draw){assert.equal(d.winners.length,n-1);assert.ok(!d.winners.includes(d.loser))}
  }
});

test('Club | private Durak hands, spectator watch and disconnection over /hq',limits,async t=>{
  const room=await pair(t);
  await join(room,await enter(t,'Зритель'));await stage(room,'hq');
  const card=(op,extra={})=>({t:'durak',op,...extra});
  const query=await action(room,0,card('watch'));
  assert.equal(one(query[0],'durak').table,null);expectNo(query.slice(1),'durak');
  await action(room,0,card('join'));
  expectNo(await action(room,0,card('start')),'durak');
  await action(room,1,card('join'));
  expectNo(await action(room,1,card('start',{seat:'H'})),'durak');
  const initial=await action(room,0,card('start'));
  const views=initial.map(list=>one(list,'durak').table);
  assert.deepEqual(views.map(q=>q.hand.length),[6,6,0]);
  assert.equal(new Set(views.flatMap(q=>q.hand)).size,12);
  assert.equal(views[0].stock,24);
  for(const view of views)assert.equal(view.players.some(q=>'hand' in q),false);
  const actor=views[0].actor==='H'?0:1;
  expectNo(await action(room,2,card('join'),card('play',{card:0,seat:views[0].actor})),'durak');
  const dealt=await action(room,actor,card('play',{card:0,rev:views[0].rev}));
  for(const list of dealt){
    const view=one(list,'durak').table;
    assert.deepEqual(view.pairs,[[views[actor].hand[0],null]]);
  }
  const own=one((await action(room,0,card('leave')))[1],'durak').table;
  assert.equal(own.phase,'lobby');assert.equal(own.owner,'G1');assert.deepEqual(own.hand,[]);
  await action(room,0,card('join'));await action(room,1,card('start'));
  const chat=await action(room,1,{t:'return'});
  const changed=one(chat[0],'durak').table;
  assert.equal(changed.phase,'lobby');assert.equal(changed.owner,'H');
  assert.equal(changed.players.length,1);assert.equal(changed.hand.length,0);
});

const hiding=(op,to)=>({t:'hiding',op,to});
function hidingView(chat){
  const runs=chat.map(messages=>{
    const views=messages.filter(m=>m.t==='hiding');
    assert.ok(views.length,'A hide-and-seek update is missing');
    return views.at(-1).run;
  });
  for(const run of runs)assert.deepEqual(run,runs[0]);
  return runs[0];
}

// A local copy of the server has the timer and date clock under test
// control. Its WebSocket heartbeat still uses the real interval clock.
async function hideClock(t){
  const child=spawn(process.execPath,['-e',`
    const clock=require('node:test').mock.timers;
    clock.enable({apis:['Date','setTimeout'],now:Date.UTC(2026,0,2,12)});
    const app=require(process.argv[1]).createServer();
    process.on('message',ms=>{clock.tick(ms);process.send('tick')});
    app.listen(0,'127.0.0.1',()=>process.send(app.address().port));
  `,require.resolve('../server.js')],{stdio:['ignore','ignore','inherit','ipc']});
  const original=addr;
  t.after(async()=>{
    addr=original;
    if(child.exitCode===null&&child.kill())await once(child,'exit',{signal:AbortSignal.timeout(4000)});
  });
  const [port]=await once(child,'message',{signal:t.signal});
  addr='127.0.0.1:'+port;
  return async(players,ms)=>{
    const ack=once(child,'message',{signal:t.signal});
    child.send(ms);await ack;
    return Promise.all(players.map(p=>p.read()));
  };
}

test('Club | private hide-and-seek invite, consent, expiry and stage cleanup',limits,async t=>{
  const tick=await hideClock(t),room=await pair(t);
  expectNo(await action(room,1,hiding('invite')),'hiding');
  await stage(room,'hq');
  const invite=hidingView(await action(room,1,hiding('invite')));
  assert.equal(invite.owner,'G1');assert.deepEqual(invite.players,['G1']);
  expectNo(await action(room,1,hiding('start')),'hiding');
  expectNo(await action(room,0,hiding('start'),hiding('invite')),'hiding');
  assert.equal(hidingView(await tick(room,60000)),null);
  await action(room,1,hiding('invite'));
  await action(room,0,hiding('join'));
  expectNo(await action(room,0,hiding('join'),hiding('start')),'hiding');
  assert.equal(hidingView(await action(room,1,hiding('start'))).seeker,'G1');
  await stage(room,'lobby');
  expectNo(await tick(room,21000),'hiding');
  await stage(room,'hq');
  assert.equal(hidingView(await action(room,0,hiding('invite'))).owner,'H');
  assert.equal(hidingView(await action(room,0,hiding('leave'))),null);
});

test('Club | two-player rounds respect both clocks, reach, floor and seeker rotation',limits,async t=>{
  const tick=await hideClock(t),room=await pair(t);
  await stage(room,'hq');
  const start=async()=>{
    await action(room,0,hiding('invite'));await action(room,1,hiding('join'));
    return hidingView(await action(room,0,hiding('start')));
  };
  const run=await start();
  assert.equal(run.phase,'hide');assert.equal(run.left,20);assert.equal(run.seeker,'H');
  const catcher=hiding('catch','G1');
  await action(room,1,position(0,10,2));
  expectNo(await action(room,0,position(0,10,3),catcher),'hiding');
  assert.equal(hidingView(await tick(room,19999)).left,1);
  const seek=hidingView(await tick(room,1));
  assert.equal(seek.phase,'seek');assert.equal(seek.left,120);
  expectNo(await action(room,1,hiding('catch','H')),'hiding');
  expectNo(await action(room,0,hiding('catch','H'),position(5,10,3),catcher,position(0,10,8),catcher),'hiding');
  const end=hidingView(await action(room,0,position(0,10,3),catcher));
  assert.deepEqual(end.caught,['G1']);assert.equal(end.phase,'end');assert.ok(end.reason);
  assert.equal((await start()).seeker,'G1');
  assert.equal(hidingView(await tick(room,20000)).phase,'seek');
  assert.equal(hidingView(await tick(room,119999)).left,1);
  const timeout=hidingView(await tick(room,1));
  assert.equal(timeout.phase,'end');assert.ok(timeout.reason);assert.deepEqual(timeout.caught,[]);
  assert.equal(hidingView(await tick(room,8000)),null);
});

test('Club | six players, no repeat captures and no inherited seat after disconnect',limits,async t=>{
  const tick=await hideClock(t),room=await pair(t);
  for(let i=2;i<6;i++)await join(room,await enter(t,'Гость '+i));
  await stage(room,'hq');await action(room,0,hiding('invite'));
  for(let i=1;i<6;i++)await action(room,i,hiding('join'));
  const run=hidingView(await action(room,0,hiding('start')));
  assert.deepEqual(run.players,['H','G1','G2','G3','G4','G5']);
  await tick(room,20000);
  await action(room,1,position(0,10,2));
  const caught=hidingView(await action(room,0,position(0,10,3),hiding('catch','G1')));
  assert.equal(caught.phase,'seek');assert.deepEqual(caught.caught,['G1']);
  expectNo(await action(room,0,hiding('catch','G1')),'hiding');
  const old=room.pop();old.send({t:'return'});await old.read();
  const reduced=hidingView(await Promise.all(room.map(p=>p.read())));
  assert.equal(reduced.players.length,5);assert.ok(!reduced.players.includes('G5'));
  const observer=await enter(t,'Новый гость');
  room.push(observer);
  const late=await action(room,5,{t:'join',code:room[0].home.code});
  const home=one(late[5],'home');
  assert.equal(home.seat,'G5');assert.deepEqual(home.club.hiding,reduced);
  expectNo(await action(room,5,position(0,10,2),hiding('join')),'hiding');
  expectNo(await action(room,0,hiding('catch','G5')),'hiding');
  assert.equal(hidingView(await action(room,0,hiding('leave'))).phase,'end');
});

test('Club | status and pointing follow the actual sender and stop when disabled',limits,async t=>{
  const room=await pair(t);
  await join(room,await enter(t,'Зритель'));
  const pointing={...position(),seat:'H',point:true,yaw:-.3,pitch:.43,status:'busy'};
  expectNo(await action(room,1,pointing),'pose');
  await stage(room,'hq');
  for(const status of ['busy','free','focus','rest','play']){
    const chat=await action(room,1,{...pointing,status});
    expectNo([chat[1]],'pose');
    for(const i of [0,2]){
      const pose=one(chat[i],'pose');
      assert.equal(pose.seat,'G1');
      assert.equal(pose.status,status);
      assert.equal(pose.point,true);
      assert.equal(pose.yaw,-.3);
      assert.equal(pose.pitch,.43);
    }
  }
  const off=await action(room,1,{...pointing,point:'yes',pitch:-100,status:'admin'});
  for(const i of [0,2]){
    const pose=one(off[i],'pose');
    assert.equal(pose.status,'free');assert.equal(pose.point,false);assert.equal(pose.pitch,-1.55);
  }
});

test('Club | only the crew can tick steps and the whole crew earns credit once',limits,async t=>{
  const room=await pair(t);await stage(room,'hq');
  const task=(op,fields={})=>({t:'task',op,...fields});
  function shared(chat){
    const views=chat.map(events=>one(events,'board').board);
    assert.deepEqual(views[0],views[1]);assert.equal(views[0].length,1);
    return views[0][0];
  }
  const checklist=[{text:'Проверить схему',done:true},{text:'  Согласовать  '},{text:' '}];
  const created=shared(await action(room,0,task('create',{title:'Встреча',assignee:room[0].id,steps:checklist})));
  const id=created.id;
  assert.deepEqual(created.steps,[{text:'Проверить схему',done:false},{text:'Согласовать',done:false}]);
  const tick=(index,done=true)=>task('step',{id,index,done});
  const finish=task('done',{id});
  expectNo(await action(room,1,tick(0)),'board','award');
  expectNo(await action(room,0,tick(-1),tick(2),tick('0'),finish),'board','award');
  assert.equal(shared(await action(room,0,tick(0))).steps[0].done,true);
  assert.deepEqual(shared(await action(room,1,task('take',{id}))).crew,room.map(p=>p.id));
  assert.equal(shared(await action(room,1,tick(0,false))).steps[0].done,false);
  assert.equal(shared(await action(room,1,tick(1))).steps[1].done,true);
  expectNo(await action(room,1,finish),'board','award');
  assert.ok(shared(await action(room,0,tick(0))).steps.every(q=>q.done));
  const done=await action(room,1,finish);
  assert.equal(shared(done).done,true);
  for(const events of done)assert.equal(one(events,'award').id,id);
  expectNo(await action(room,0,finish,tick(1,false)),'board','award');
});

test('Club | live drawings are shared, bounded and editable only by the sender',limits,async t=>{
  const room=await pair(t);
  const ink=(n,overrides={})=>({t:'draw',op:'ink',seat:'H',ink:n%6,size:1+n%3,pts:[n,0,1000,444],...overrides});
  const get={t:'getSketch'};
  const sketches=async(who,request)=>{
    const chat=await action(room,who,request);
    const views=chat.map(events=>one(events,'sketch').strokes);
    assert.deepEqual(views[0],views[1]);return views[0];
  };
  expectNo(await action(room,0,ink(2),get),'sketch');
  await stage(room,'hq');
  for(const fields of [{pts:[]},{pts:[1,2,3,4,5]},{pts:[0,1,2,3.25]},{pts:[0,0,1001,4]},
      {pts:Array(202).fill(0)},{size:0},{ink:6}]){
    expectNo(await action(room,1,ink(1,fields)),'sketch');
  }
  const host=await sketches(0,ink(1));
  assert.deepEqual(host,[{seat:'H',ink:1,size:2,pts:[1,0,1000,444]}]);
  const both=await sketches(1,ink(2));
  assert.equal(both[1].seat,'G1');assert.equal(both.length,2);
  await sketches(1,ink(3));
  assert.deepEqual(await sketches(1,{t:'draw',op:'undo'}),both);
  assert.deepEqual(await sketches(1,{t:'draw',op:'clear',seat:'H'}),host);
  const seen=await action(room,1,get);
  assert.deepEqual(one(seen[1],'sketch').strokes,host);expectNo([seen[0]],'sketch');
  let latest;
  for(let n=0;n<81;n++)latest=await sketches(1,ink(n));
  assert.equal(latest.length,80);assert.equal(latest[0].pts[0],1);assert.equal(latest.at(-1).pts[0],80);
  assert.ok(latest.every(line=>line.seat==='G1'));
});

// The alternate clock is confined to a private server process. Advancing
// it over IPC keeps sleep and hour-boundary checks independent of wall time.
test('Club | the whole room must sleep and waking skips just this night',limits,async t=>{
  const child=spawn(process.execPath,['-e',`
    const timers=require('node:test').mock.timers;
    timers.enable({apis:['setTimeout','setInterval']});
    let hour=1;
    Date.now=()=>hour*3600000+10000;
    const app=require(process.argv[1]).createServer();
    process.on('message',m=>{
      hour=m.hour??hour;
      timers.tick(m.ms);
      process.send('advanced');
    });
    app.listen(0,'127.0.0.1',()=>process.send(app.address().port));
  `,require.resolve('../server.js')],{stdio:['ignore','ignore','inherit','ipc']});
  t.after(async()=>{
    if(child.exitCode===null&&child.kill())await once(child,'exit',{signal:AbortSignal.timeout(4000)});
  });
  const [port]=await once(child,'message',{signal:t.signal});
  const original=addr;
  let room;
  try{
    addr='127.0.0.1:'+port;
    room=await pair(t);
  }finally{addr=original}
  async function advance(ms,hour){
    const ack=once(child,'message',{signal:t.signal});
    child.send({ms,hour});await ack;
    return Promise.all(room.map(v=>v.read()));
  }
  const bed=(who,id)=>action(room,who,position(0,-11,-9.3),{t:'sit',id});
  assert.equal((await stage(room,'hq')).night,false);
  expectNo(await advance(2600,2.49),'period');
  for(const events of await advance(2600,2.5))assert.equal(one(events,'period').night,true);
  placement(await bed(0,'s1'),{H:'s1'},{});
  // One player in a chair must not count as asleep.
  placement(await action(room,1,position(),desk('sit')),{H:'s1',G1:'desk1'},{});
  expectNo(await advance(2000),'period','placeState');
  placement(await action(room,1,{t:'rise'}),{H:'s1'},{});
  placement(await bed(1,'s2'),{H:'s1',G1:'s2'},{});
  expectNo(await advance(1700),'period','placeState');
  placement(await action(room,0,{t:'rise'}),{G1:'s2'},{});
  expectNo(await advance(2000),'period','placeState');
  placement(await bed(0,'s1'),{H:'s1',G1:'s2'},{});
  expectNo(await advance(1799),'period','placeState');
  const wake=await advance(1);
  for(const events of wake)assert.deepEqual(one(events,'period'),{t:'period',night:false,wake:true});
  placement(wake,{},{});
  expectNo(await advance(2600),'period');
  expectNo(await advance(2600,3.99),'period');
  for(const events of await advance(2600,4))assert.equal(one(events,'period').night,true);
});

// Isolate the deployed dealer with synthetic room members. This also lets
// tests force specific side pots without exposing a client-side dealing API.
function pokerFixture(n=2){
  const fs=require('node:fs'),path=require('node:path'),local=path.join(__dirname,'poker.js');
  const src=fs.readFileSync(fs.existsSync(local)?local:path.resolve(__dirname,'../server.js'),'utf8');
  const code=src.slice(src.indexOf('function pokerBest('),src.indexOf('// End of club poker module.'));
  const events=[],awards=[];
  const mod=new Function('require','send','bad','clubResult',code+
    '\nreturn {poker,pokerEnd,pokerLeave,pokerReset,pokerBest,pokerDeck};')(
    require,(p,m)=>{p.table=structuredClone(m.table);events.push(p.seat)},()=>{},
    (r,kind,seats)=>{assert.equal(kind,'poker');awards.push(seats)});
  const players=Array.from({length:n},(_,i)=>({seat:i?'G'+i:'H',name:'P'+i}));
  const room={people:new Set(players),play:'hq'};
  function act(i,op,amount){
    events.length=0;
    mod.poker(room,players[i],{t:'poker',op,amount,seat:'invalid'});
    return players[i].table;
  }
  for(let i=0;i<n;i++)act(i,'join');
  return {room,players,act,events,awards,...mod};
}

test('Club poker | 52 distinct cards, best five, wheel, kickers and two triples',()=>{
  const {pokerBest,pokerDeck}=pokerFixture();
  const deck=pokerDeck();
  assert.equal(deck.length,52);assert.equal(new Set(deck).size,52);
  assert.ok(deck.every(c=>/^(?:[2-9AJQK]|10)[SHDC]$/.test(c)));
  const score=s=>pokerBest(s.split(' ')).score;
  const hands=[
    '2C 3D 5S 7D 9S 10D QC','2C 2D 5S 7D 9S 10D QC','2C 2D 5S 5D 9S 10D QC',
    '2C 2D 2S 7D 9S 10D QC','2C 3D 4S 5D 9S AD QC','2C 3C 5C 7C 9C 10D QC',
    '2C 2D 2S 3D 3S 3H QC','2C 2D 2S 2H 9S 10D QC','2C 3C 4C 5C 9S AC QD',
    '10C JC QC KC AC 5D 8H'
  ].map(score);
  for(let i=1;i<hands.length;i++)assert.ok(hands[i]>hands[i-1]);
  assert.ok(score('2C 3D 4S 5D 6H AD QC')>hands[4]);
  assert.equal(score('3C 3D 3S 2H 2S 8D AC'),hands[6]);
  assert.ok(score('8S 8D AD 10C 7S 9H KC')>score('8H 8C AD 10D 7S 9H KD')-1);
  assert.ok(score('8S 8D AD 10C 7S 9H KC')>score('8H 8C AD 6D 7S 9H KD'));
});

test('Club poker | heads-up blinds, privacy, actor validation, all streets and dealer rotation',()=>{
  const {room,players,act,events,awards}=pokerFixture();
  act(1,'start');assert.equal(events.length,0);
  const first=act(0,'start');
  assert.deepEqual(first.players.map(x=>x.bet),[10,20]);
  assert.deepEqual([first.actor,first.dealer,first.toCall,first.minRaise,first.maxRaise],['H','H',10,40,1000]);
  assert.equal(new Set(players.flatMap(p=>p.table.hand)).size,4);
  assert.ok(first.players.every(x=>!x.show.length));
  const watcher={seat:'G2',name:'V'};room.people.add(watcher);
  act(1,'watch');assert.deepEqual(events,['G1']);
  act(1,'call');assert.equal(events.length,0);
  for(const amount of [39,40.5,1001,'50',null]){act(0,'raise',amount);assert.equal(events.length,0)}
  act(0,'raise',60);
  assert.deepEqual(watcher.table.hand,[]);
  assert.deepEqual(watcher.table.actions,[]);
  assert.equal(players[1].table.toCall,40);
  act(1,'call');
  for(const count of [3,4,5]){
    assert.equal(players[0].table.board.length,count);
    assert.equal(players[0].table.actor,'G1');
    act(1,'call');act(0,'call');
  }
  const end=players[0].table;
  assert.equal(end.phase,'end');assert.equal(end.street,'showdown');assert.equal(end.pot,120);
  assert.ok(end.players.every(x=>x.show.length===2&&x.combo));
  assert.equal(end.players.reduce((n,x)=>n+x.chips,0),2000);assert.deepEqual(awards,[end.winners]);
  act(1,'call');assert.equal(awards.length,1);
  assert.equal(act(0,'next').dealer,'G1');
  const fold=act(1,'fold');assert.deepEqual(fold.winners,['H']);
  assert.ok(fold.players.every(x=>!x.show.length));assert.equal(awards.length,2);
});

test('Club poker | short all-in, side pots, odd chips on ties and uncalled returns',()=>{
  const {room,act,players,awards,pokerEnd}=pokerFixture(3);
  room.poker.players[2].chips=85;
  act(0,'start');act(0,'raise',60);act(1,'call');act(2,'raise',85);
  assert.equal(players[0].table.toCall,25);
  assert.ok(!players[0].table.actions.some(a=>a.op==='raise'));
  act(0,'call');act(1,'call');
  assert.equal(players[0].table.board.length,3);
  const table=room.poker;
  function settle(hands,totals,fold=-1){
    table.board=['2C','3S','5D','8D','10D'];table.phase='play';table.street='river';
    table.players.forEach((p,i)=>Object.assign(p,{cards:hands[i].split(' '),total:totals[i],
      fold:i===fold,chips:0,paid:0,score:0,combo:''}));
    pokerEnd(room,table);pokerEnd(room,table);
    return table.players.map(p=>p.chips);
  }
  assert.deepEqual(settle(['AS AH','KS KH','JS JH'],[25,60,100]),[75,70,40]);
  assert.deepEqual(awards,[['G1','H']]);
  assert.deepEqual(settle(['AS AH','AC AD','JS JH'],[25,25,25],2),[37,38,0]);
  assert.equal(awards.length,2);
});

test('Club poker | six players, leaving in turn and owner handover, automatic all-in runout and reset',()=>{
  const {room,players,act,pokerLeave,pokerReset,awards}=pokerFixture(6);
  const start=act(0,'start');
  assert.equal(start.actor,'G3');assert.equal(new Set(players.flatMap(p=>p.table.hand)).size,12);
  pokerLeave(room,players[0]);
  assert.equal(players[1].table.owner,'G1');assert.equal(players[1].table.actor,'G3');
  pokerLeave(room,players[3]);
  assert.equal(players[1].table.actor,'G4');
  act(4,'raise',1000);act(5,'call');act(1,'call');act(2,'call');
  const table=players[1].table;
  assert.equal(table.phase,'end');assert.equal(table.board.length,5);assert.equal(table.pot,4000);
  assert.equal(table.players.reduce((a,b)=>a+b.chips,0),4000);assert.equal(awards.length,1);
  assert.equal(act(1,'next').phase,'play');
  pokerReset(room);assert.ok(players.every(p=>p.table===null));
});

// Use the same room and ordering barriers as the other Club websocket tests.
const radioCommand=room=>(op,fields={})=>({t:'radio',room:room[0].home.code,op,...fields});

test('Club | stereo joins in sync, only the DJ or host controls it and HQ requires the speaker',limits,async t=>{
  const players=await pair(t),radio=radioCommand(players);
  const created=await action(players,1,radio('play',{key:'mist'}));
  const track=one(created[0],'radio').song;
  assert.equal(track.key,'mist');assert.equal(track.seat,'G1');
  assert.equal(track.size,0);assert.ok(track.start>0);
  assert.deepEqual(one(created[1],'radio').song,track);
  await join(players,await enter(t,'Слушатель'));
  const watched=await action(players,2,radio('watch',{echo:9123}));
  const state=one(watched[2],'radio');
  assert.equal(state.echo,9123);assert.ok(state.at>0);
  assert.deepEqual(state.song,track);expectNo(watched.slice(0,2),'radio');
  const stop=radio('stop',{id:track.id});
  expectNo(await action(players,2,stop,radio('play',{key:'alarm'})),'radio');
  await stage(players,'hq');
  const check=await action(players,0,radio('watch'));
  assert.deepEqual(one(check[0],'radio').song,track);
  // No pose, wrong floor and a distant position all fail even for the host.
  expectNo(await action(players,0,stop),'radio');
  expectNo(await action(players,0,position(5,6.8,2.55),stop),'radio');
  expectNo(await action(players,0,position(0,-8,2.55),stop,radio('play',{key:'alarm'})),'radio');
  const ended=await action(players,0,position(0,6.8,2.55),stop);
  for(const events of ended)assert.equal(one(events,'radio').song,null);
  const next=await action(players,0,radio('play',{key:'alarm'}));
  const current=one(next[2],'radio').song;
  assert.equal(current.key,'alarm');assert.notEqual(current.id,track.id);
  expectNo(await action(players,0,stop),'radio');
  const stopped=await action(players,0,radio('stop',{id:current.id}));
  for(const events of stopped)assert.equal(one(events,'radio').song,null);
});

test('Club | shared MP3 stays in its room, streams in order, supports late listeners and expires on DJ exit',limits,async t=>{
  const players=await pair(t),radio=radioCommand(players),outside=await enter(t,'Другая группа');
  // Synthetic MPEG-1 Layer III frames, no personal or third-party audio.
  const block=36864,bytes=Buffer.alloc(417*92);
  for(let k=0;k<bytes.length;k+=417)bytes.writeUInt32BE(0xfffb9000,k);
  const cmd=radio('play',{key:'file',size:bytes.length,ticket:123,title:'Тест.mp3'});
  const created=await action(players,1,cmd);
  const prep=one(created[0],'radio').song,id=prep.id;
  assert.equal(prep.size,bytes.length);assert.equal(prep.start,0);assert.equal(prep.key,'file');
  const ready=created[1].find(m=>m.t==='radio'&&m.op==='ready');
  assert.equal(ready.id,id);assert.equal(ready.ticket,123);
  const put=offset=>radio('put',{id,offset,data:bytes.toString('base64',offset,offset+block)});
  const get=offset=>radio('get',{id,offset});
  // Even the host cannot write into the DJ's upload, or read unwritten bytes.
  expectNo(await action(players,0,put(0),get(0)),'radio');
  const first=await action(players,1,put(0));
  expectNo([first[0]],'radio');
  const ack=one(first[1],'radio');assert.equal(ack.op,'ack');assert.equal(ack.offset,block);
  expectNo(await action(players,0,get(1),get(block)),'radio');
  const second=await action(players,1,put(block));
  const live=one(second[0],'radio').song;
  assert.equal(live.id,id);assert.ok(live.start>0);
  assert.deepEqual(one(second[1],'radio').song,live);
  await join(players,await enter(t,'Опоздавший'));
  const state=await action(players,2,radio('watch'));
  assert.deepEqual(one(state[2],'radio').song,live);
  const parts=[];
  for(const offset of [0,block]){
    // The server paces successive requests from the same listener at 12 ms.
    if(offset)await new Promise(resolve=>setTimeout(resolve,20));
    const result=await action(players,2,get(offset));
    expectNo(result.slice(0,2),'radio');
    const chunk=one(result[2],'radio');
    assert.equal(chunk.op,'chunk');assert.equal(chunk.id,id);assert.equal(chunk.offset,offset);
    parts.push(Buffer.from(chunk.data,'base64'));
  }
  assert.deepEqual(Buffer.concat(parts),bytes);
  expectNo(await action([outside],0,get(0),{...get(0),room:outside.home.code}),'radio');
  const left=await action(players,1,{t:'return'});
  for(const i of [0,2])assert.equal(one(left[i],'radio').song,null);
  expectNo(await action(players,0,get(0)),'radio');
});

test('Club | stereo rejects unknown tracks, oversized files and invalid MP3 headers, then clears for another game',limits,async t=>{
  const players=await pair(t),radio=radioCommand(players);
  const file=size=>radio('play',{key:'file',size,ticket:2,title:'Тест'});
  expectNo(await action(players,0,radio('play',{key:'other'}),file(127),file(8*1024*1024+1)),'radio');
  const prep=await action(players,0,file(256)),id=one(prep[1],'radio').song.id;
  const rejected=await action(players,0,radio('put',{id,offset:0,data:Buffer.alloc(256).toString('base64')}));
  assert.equal(one(rejected[1],'radio').song,null);
  const playing=await action(players,1,radio('play',{key:'mist'}));
  assert.equal(one(playing[0],'radio').song.seat,'G1');
  await action(players,0,{t:'choose',mode:'chase',map:'town'});
  await stage(players,'chase');
  expectNo(await action(players,1,radio('watch'),radio('play',{key:'alarm'})),'radio');
  await stage(players,'lobby');
  const after=await action(players,0,radio('watch'));
  assert.equal(one(after[0],'radio').song,null);
});

test('Club | host moves the same group between maps and back without losing tasks',limits,async t=>{
 const room=await pair(t);await stage(room,'hq');
 const task=one((await action(room,0,{t:'task',op:'create',title:'Проверка перехода'}))[0],'board').board[0];
 expectNo(await action(room,1,{t:'travel',map:'dust'}),'travel');
 for(const map of ['dust','market','maze','town']){
   const changes=await action(room,0,{t:'travel',map});
   for(const list of changes){
     const c=one(list,'travel').club;
     assert.equal(c.play,'hq');assert.equal(c.map,map);
     assert.deepEqual(c.spots,{});assert.equal(c.layout.length,6);
   }
 }
 for(const list of await action(room,1,{t:'task',op:'take',id:task.id})){
   const q=one(list,'board').board[0];assert.equal(q.id,task.id);assert.deepEqual(q.crew,[room[1].id]);
 }
});
test('Club | kick swings without a target, server chooses contact and rear reaction with cooldown',limits,async t=>{
 const target=body=>({...position(0,9,2),body});
 for(const [pose,to,rear] of [
   [null,'',false],[position(0,9,8),'',false],[position(5,9,2),'',false],
   [target(Math.PI),'G1',false],[target(Math.PI/2),'G1',false],[target(0),'G1',true]
 ]){
   const room=await pair(t);await stage(room,'hq');
   if(pose)await action(room,1,pose);
   const kick={t:'kick',to:pose?'G1':'',seat:'G1',rear:!rear,dx:8,dz:19};
   for(const list of await action(room,0,position(0,9,3),kick,kick)){
     const e=one(list,'kick');
     assert.deepEqual([e.seat,e.to,e.rear,e.dx,e.dz],['H',to,rear,0,to?-1:0]);
   }
 }
});

test('Club poker | simultaneous seats use the same lobby snapshot but deal requires the final roster',()=>{
  const {room,players,poker}=pokerFixture(1);
  const snap=room.poker.rev;
  for(const seat of ['G1','G2']){
    const guest={seat,name:seat};
    players.push(guest);room.people.add(guest);
    poker(room,guest,{t:'poker',op:'join',rev:snap});
    poker(room,guest,{t:'poker',op:'join',rev:snap});
  }
  assert.deepEqual(room.poker.players.map(x=>x.seat),['H','G1','G2']);
  poker(room,players[0],{t:'poker',op:'start',rev:snap});
  assert.equal(room.poker.phase,'lobby');
  poker(room,players[0],{t:'poker',op:'start',rev:room.poker.rev});
  assert.equal(room.poker.phase,'play');
  const drawn=players.flatMap(p=>p.table.hand);
  assert.equal(drawn.length,6);assert.equal(new Set(drawn).size,6);
});
