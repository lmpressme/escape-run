'use strict';
// 18.7 · "Монстр-яйцо": server-run chase at the nest, with bots.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {readFileSync}=require('node:fs');
const source=readFileSync(require.resolve('../server.js'),'utf8');
const attach=new Function('require',source.slice(source.indexOf('function attachHeadquarters('))+
  '\nreturn attachHeadquarters;')(require);
const core=new Function(source.slice(source.indexOf('function townFittings(){'),source.indexOf('function normalizeLayout('))+
  source.slice(source.indexOf('// BEGIN MONSTER CORE'),source.indexOf('// END MONSTER CORE'))+
  '\nreturn {MONSTER,monsterGrid,monsterPath,monsterSees,monsterThink,runnerThink,monsterFree};')();
const NEST=core.MONSTER.nest;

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
    const last=()=>packets.findLast(m=>m.t==='monster'&&'state' in m)?.state;
    return {send,packets,last,code:packets.findLast(m=>m.t==='home').code,
      pose:(x,z,h=0,yaw=0)=>send({t:'pose',x,z,h,yaw}),m:(op,f={})=>send({t:'monster',op,...f})};
  }
  const a=player(1);
  const join=n=>{const p=player(n);p.send({t:'join',code:a.code});return p};
  a.send({t:'launch'});
  return {a,join,tick:ms=>t.mock.timers.tick(ms)};
}

test('Monster | grid, routes around walls, corner cutting and line of sight',()=>{
  const g=core.monsterGrid();
  assert.ok(core.monsterFree(g,NEST.x,NEST.z),'the nest stands on open floor');
  assert.ok(g.doors.length>10,'doorways found for ambushes');
  const far={x:9.87,z:-1.38};
  const path=core.monsterPath(g,NEST,far);
  assert.ok(path.length>=2&&path.length<40,'a smoothed route across the house');
  let at=NEST;
  for(const p of path){assert.ok(core.monsterSees(g,at,p),'each straight leg is clear');at=p}
  assert.ok(Math.hypot(at.x-far.x,at.z-far.z)<.5);
  assert.equal(core.monsterSees(g,NEST,far),false,'walls block the view');
});

test('Monster | the AI bot predicts, and falls back to doorways when it loses sight',()=>{
  const g=core.monsterGrid();
  const bot={x:NEST.x,z:NEST.z};
  // A runner in plain view moving east: the goal leads the runner.
  core.monsterThink(g,bot,[{id:'H',x:NEST.x+3,z:NEST.z}],1000,()=>.5);
  core.monsterThink(g,bot,[{id:'H',x:NEST.x+3.5,z:NEST.z}],1500+1,()=>.5);
  assert.equal(bot.mind.goal.kind,'chase');
  assert.ok(bot.mind.goal.x>NEST.x+3.5,'intercepts ahead of the runner');
  // Out of sight for long: an ambush at a doorway, not a beeline through walls.
  const lost={x:NEST.x,z:NEST.z};
  core.monsterThink(g,lost,[{id:'H',x:9.87,z:-1.38}],1000,()=>.5);
  assert.equal(lost.mind.goal.kind,'ambush');
  assert.ok(lost.path.length>0);
  // A runner bot flees away from a monster in view.
  const r={x:NEST.x+2,z:NEST.z};
  core.runnerThink(g,r,{x:NEST.x,z:NEST.z},1000,()=>.3);
  const end=r.path.at(-1);
  assert.ok(end&&Math.hypot(end.x-NEST.x,end.z-NEST.z)>Math.hypot(r.x-NEST.x,r.z-NEST.z));
});

test('Monster | role pick, invite, AI monster hatches, chases and catches, E again leaves',t=>{
  const {a,join,tick}=room(t);
  const b=join(2);
  a.pose(NEST.x+.5,NEST.z);
  a.m('open',{role:'runner'});
  let s=a.last();
  assert.equal(s.phase,'lobby');assert.equal(s.players[0].role,'runner');
  a.m('invite');
  assert.equal(b.packets.findLast(m=>m.op==='invite').from,'Игрок 1');
  b.m('open',{role:'runner',invite:true});
  assert.equal(a.last().players.length,2);
  b.m('start');assert.equal(a.last().phase,'lobby','only the owner starts');
  a.m('start');
  s=a.last();
  assert.equal(s.phase,'hatch');assert.equal(s.mode,'ai');assert.equal(s.monster,'BOT');
  assert.equal(s.players.filter(q=>q.bot).length,1,'a bot fills the runners up to three');
  b.pose(NEST.x+8,NEST.z+30);
  tick(3100);
  assert.equal(a.last().phase,'play');
  // E at the nest during the round: G1 leaves and is a normal player again.
  b.m('open');
  assert.ok(!a.last().players.some(q=>q.seat==='G1'));
  // Standing next to the nest: the monster reaches the player quickly.
  for(let i=0;i<60&&!a.last().caught.includes('H');i++){a.pose(NEST.x+.5,NEST.z);tick(100)}
  assert.ok(a.last().caught.includes('H'));
  assert.ok(a.packets.some(m=>m.op==='caught'&&m.id==='H'&&m.by==='BOT'));
  for(const bot of a.last().bots.filter(b=>b.id!=='BOT'&&!b.caught))
    assert.ok(Math.hypot(bot.x-NEST.x,bot.z-NEST.z)>4,'chicks start away from the nest');
});

test('Monster | one human monster catches with lag compensation; timeout ends the round',t=>{
  const {a,join,tick}=room(t);
  const b=join(2);
  a.pose(NEST.x,NEST.z);b.pose(NEST.x+1,NEST.z);
  a.m('open',{role:'monster'});b.m('open',{role:'runner'});
  a.m('start');
  let s=a.last();
  assert.equal(s.mode,'one');assert.equal(s.monster,'H');
  assert.equal(s.players.filter(q=>q.bot).length,2);
  tick(3100);
  // The runner was beside the monster 0.2 s ago, then stepped away.
  b.pose(NEST.x+1,NEST.z);tick(200);b.pose(NEST.x+4,NEST.z);
  b.m('catch',{to:'H'});
  a.m('catch',{to:'G1'});
  assert.ok(a.last().caught.includes('G1'),'the catch counts as the monster saw it');
  a.m('catch',{to:'E1'});
  tick(121000);
  s=a.last();
  assert.equal(s.phase,'end');
  tick(9000);
  assert.equal(a.last(),null,'the nest is free again');
});
