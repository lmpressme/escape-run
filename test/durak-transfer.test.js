'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const src=readFileSync(join(__dirname,'../server.js'),'utf8')
  .split('// BEGIN CLUB DURAK')[1].split('// END CLUB DURAK')[0];
const seat=i=>i?'G'+i:'H';

// Run the production room handler with a deterministic shuffle. Store only
// the last packet delivered to each connection, as the browser does.
function table(n,seed=12){
  const players=Array.from({length:n},(_,i)=>({seat:seat(i),name:'Игрок '+i}));
  const room={play:'hq',people:new Set(players)},views={},wins=[];
  const send=(p,m)=>views[p.seat]=m.table;
  const randomInt=max=>Math.floor((seed=(Math.imul(seed,1664525)+1013904223)>>>0)*max/4294967296);
  const engine=new Function('require','send','bad','all','clubResult',src+
    '\nreturn {durak,durakBroadcast,durakLead,durakLeave}')(
    ()=>({randomInt}),send,()=>{},(r,m)=>r.people.forEach(p=>send(p,m)),(r,game,seats)=>wins.push(seats));
  const act=(s,op,fields={})=>engine.durak(room,players.find(p=>p.seat===s),{t:'durak',op,...fields});
  const card=(s,c,op='play')=>act(s,op,{card:views[s].hand.indexOf(c),rev:views[s].rev});
  const variant=v=>act('H','variant',{variant:v});
  const sit=()=>players.forEach(p=>act(p.seat,'join',{rev:0}));
  function deal(hands,stock=[]){
    sit();variant('transfer');act('H','start');
    const d=room.durak;
    if(!hands)return d;
    d.stock=stock;d.trump=stock.at(-1)||'AD';d.round=0;
    d.players.forEach((p,i)=>{p.hand=hands[i]?hands[i].split(' '):[];p.out=!p.hand.length});
    d.discard=36-stock.length-d.players.reduce((total,p)=>total+p.hand.length,0);
    engine.durakLead(d,'H');engine.durakBroadcast(room);
    return d;
  }
  return {room,views,wins,act,card,variant,sit,deal,leave:i=>engine.durakLeave(room,players[i])};
}

test('Durak | concurrent seats, explicit deal, owner settings and disconnect',()=>{
  for(let n=2;n<=6;n++){
    const f=table(n),{views,act,room,variant}=f;
    act('H','join',{rev:0});
    assert.equal(views.H.variant,'throw');
    variant('transfer');
    const rev=views.H.rev;
    for(let i=1;i<n;i++)act(seat(i),'join',{rev});
    for(const v of Object.values(views)){
      assert.equal(v.phase,'lobby');assert.equal(v.players.length,n);
      assert.equal(v.variant,'transfer');assert.equal(v.hand.length,0);
    }
    act('G1','variant',{seat:'H',variant:'throw'});variant('unknown');
    act('G1','start',{seat:'H'});act('H','start',{rev});
    assert.equal(views.H.variant,'transfer');assert.equal(views.H.phase,'lobby');
    act('H','start',{rev:views.H.rev});
    assert.equal(room.durak.stock.length,36-6*n);
    assert.equal(new Set(Object.values(views).flatMap(v=>v.hand)).size,6*n);
    variant('throw');f.leave(0);
    assert.equal(views.G1.phase,'lobby');assert.equal(views.G1.owner,'G1');
    assert.equal(views.G1.variant,'throw');assert.deepEqual(views.G1.hand,[]);
    assert.deepEqual(f.wins,[]);
  }
});

test('Durak | head-to-head transfer differs from beating with the same trump',()=>{
  const {deal,views,act,card,wins,variant}=table(2);
  const d=deal(['6S 7S 7D','6D 8H']);
  card('H','6S');
  const v=views.G1;
  assert.deepEqual(v.transfer,[0]);assert.deepEqual(v.legal,[0]);
  assert.equal(v.transferTo,'H');assert.deepEqual(views.H.transfer,[]);
  assert.equal(views.H.transferTo,'');
  for(const card of [1,-1,'0',.5])act('G1','transfer',{card});
  act('H','transfer',{seat:'G1',card:0});act('G1','transfer',{card:0,rev:v.rev-1});
  assert.equal(d.rev,v.rev);
  card('G1','6D','transfer');
  assert.equal(d.defender,'H');assert.equal(d.attacker,'G1');assert.equal(d.limit,2);
  assert.deepEqual(views.H.pairs,[['6S',null],['6D',null]]);
  assert.equal(views.H.defendIndex,0);
  card('H','7S');assert.equal(views.H.defendIndex,1);
  card('H','7D');assert.equal(d.phase,'end');assert.deepEqual(wins,[['H']]);
  variant('throw');act('H','next');
  assert.equal(views.H.variant,'throw');assert.equal(views.H.round,1);
});

test('Durak | chained transfers, ordered covers and defender drawing last despite the wrap',()=>{
  const {deal,views,act,card}=table(3);
  const d=deal(['6S 7S 7H 7C 6D 9H','6H 8S 9S KS QD AD','6C 7D 8D 9D AH AS'],
    ['10S','10H','10C','JH','JC','JD']);
  card('H','6S');card('G1','6H','transfer');card('G2','6C','transfer');
  assert.equal(views.H.defender,'H');assert.equal(views.H.transferTo,'G1');
  assert.equal(views.H.limit,5);
  card('H','7S');
  assert.deepEqual(views.H.transfer,[]);
  const rev=d.rev;
  card('H','6D','transfer');card('H','7C');act('G1','pass');
  assert.equal(d.rev,rev);
  card('H','7H');card('H','7C');
  assert.equal(d.actor,'G1');act('G1','pass');act('G2','pass');
  assert.equal(d.actor,'H');assert.equal(d.round,2);assert.equal(d.stock.length,0);
  assert.ok(views.G1.hand.includes('10S'));assert.ok(views.G2.hand.includes('10H'));
  for(const c of ['10C','JH','JC','JD'])assert.ok(views.H.hand.includes(c));
});

test('Durak | transfer respects capacity, skips retired players and cannot follow a cover',()=>{
  const a=table(3);
  a.deal(['6S QS 9H','6H JC','8D']);a.card('H','6S');
  assert.deepEqual(a.views.G1.transfer,[]);
  a.card('G1','6H','transfer');assert.equal(a.views.G1.defender,'G1');
  const b=table(4);
  b.deal(['6S QS 9H','6H JC','','8D QH']);b.card('H','6S');
  assert.equal(b.views.G1.transferTo,'G3');b.card('G1','6H','transfer');
  assert.equal(b.views.H.actor,'G3');
  const c=table(2);
  c.deal(['6S 6H 8H 9H','7S 6C JD']);c.card('H','6S');c.card('G1','7S');c.card('H','6H');
  assert.deepEqual(c.views.G1.transfer,[]);
});

test('Durak | pending rules apply once, after taking an entire attack with an extra throw',()=>{
  const {deal,views,act,card,variant}=table(3);
  const d=deal(['6S 7D 6D 9S','6H 8C 7H','7S 9H JH']);
  card('H','6S');variant('throw');
  for(const v of Object.values(views)){
    assert.equal(v.variant,'transfer');assert.equal(v.nextVariant,'throw');
  }
  variant('transfer');assert.equal(views.H.nextVariant,'');variant('throw');
  card('G1','6H','transfer');card('G2','7S');act('G2','take');
  assert.equal(d.actor,'H');assert.equal(views.H.taking,true);
  assert.equal(views.H.variant,'transfer');assert.equal(views.H.defendIndex,-1);
  card('H','6D');
  assert.equal(views.H.variant,'throw');assert.equal(views.H.nextVariant,'');
  assert.equal(d.round,2);assert.equal(d.actor,'H');
  assert.deepEqual(views.G2.hand.slice().sort(),['6D','6H','6S','7S','9H','JH']);
});

test('Durak | seeded games with active transfers finish for every table size without losing cards',()=>{
  for(let n=2;n<=6;n++){
    let moved=0;
    for(const seed of [6,12,47,105]){
      const {deal,views,act,wins}=table(n,seed),d=deal();
      for(let step=0;;step++){
        const live=[...d.stock,...d.pairs.flat().filter(Boolean),...d.players.flatMap(p=>p.hand)];
        assert.equal(live.length+d.discard,36);assert.equal(new Set(live).size,live.length);
        if(d.phase==='end')break;
        assert.ok(step<1800,'Stalled with '+n+' players and seed '+seed);
        assert.ok(d.pairs.length<=d.limit&&d.limit<=6);
        assert.notEqual(d.attacker,d.defender);
        const v=views[d.actor],rev=v.rev;
        assert.ok(v.hand.length>0);
        for(const [s,view] of Object.entries(views))if(s!==d.actor){
          assert.equal(view.transfer.length+view.legal.length,0);assert.equal(view.transferTo,'');
        }
        if(v.transfer.length){
          assert.equal(v.actor,v.defender);
          act(d.actor,'transfer',{card:v.transfer[0],rev});moved++;
        }else if(v.legal.length)act(d.actor,'play',{card:v.legal[0],rev});
        else act(d.actor,v.actor===v.defender?'take':'pass',{rev});
        assert.ok(d.rev>rev);
      }
      assert.deepEqual(wins,[d.winners]);
    }
    assert.ok(moved>0);
  }
});
