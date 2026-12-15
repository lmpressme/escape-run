'use strict';
// 18.7 bots: they act only through the normal command path, see only the
// packet their own seat would receive, and keep every game moving to an end.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const server=readFileSync(join(__dirname,'../server.js'),'utf8');
const between=(a,b)=>server.slice(server.indexOf(a),server.indexOf(b));

// A fake clock: bot timers queue here and run when the test says so.
function clock(){
  const queue=[];
  const setTimeout=(fn,ms)=>{
    assert.ok(ms>=800&&ms<=1500+900,'bot pause '+ms);
    queue.push(fn);return {unref(){}};
  };
  return {setTimeout,queue,run(limit=5000){let n=0;while(queue.length&&n++<limit)queue.shift()();return n}};
}
let seed=7;
const random=()=>(seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296;

function durakTable(){
  const src=between('// BEGIN CLUB DURAK','// END CLUB DURAK');
  const human={seat:'H',name:'Хозяин',ws:{readyState:1}};
  const room={play:'hq',people:new Set([human])},views={},wins=[],bad=[],time=clock();
  const engine=new Function('require','send','bad','all','clubResult','setTimeout',src+
    '\nreturn {durak,durakView,durakBotChoose,durakLeave}')(
    ()=>({randomInt:n=>Math.floor(random()*n)}),(p,m)=>{views[p.seat]=m.table},
    (p,text)=>bad.push([p.seat,text]),()=>{},(r,g,seats)=>wins.push(seats),time.setTimeout);
  const act=(op,f={})=>engine.durak(room,human,{t:'durak',op,...f});
  return {engine,room,human,views,wins,bad,time,act};
}

test('Bots | durak: owner adds bots, bots see only their own hand, games finish',()=>{
  for(const n of [1,2,5]){
    const f=durakTable();
    f.act('join');
    for(let i=0;i<n;i++)f.act('bot');
    assert.equal(f.views.H.players.length,n+1);
    assert.ok(f.views.H.players.slice(1).every(p=>p.bot&&/^Бот /.test(p.name)));
    f.act('bot');f.act('bot');f.act('bot');f.act('bot');f.act('bot');
    assert.equal(f.room.durak.players.length,6);
    while(f.room.durak.players.length>n+1)f.act('unbot');
    f.act('start');
    let turns=0;
    while(f.room.durak.phase==='play'&&turns++<600){
      const d=f.room.durak;
      for(const q of d.players.filter(q=>q.bot)){
        // Honesty: the bot's packet carries its own cards and no other hand.
        const view=f.engine.durakView(d,q.seat),json=JSON.stringify(view);
        assert.deepEqual(view.hand,q.hand);
        for(const o of d.players)if(o!==q)for(const c of o.hand)
          if(!d.pairs.flat().includes(c)&&c!==d.trump)assert.ok(!json.includes('"'+c+'"'),q.seat+' saw '+c);
        for(const c of d.stock.slice(0,-1))assert.ok(!json.includes('"'+c+'"'),q.seat+' saw the stock');
      }
      if(d.actor==='H'){
        const v=f.views.H;
        if(v.legal.length)f.act('play',{card:v.legal[0],rev:v.rev});
        else f.act(v.defender==='H'?'take':'pass',{rev:v.rev});
      }else{
        assert.equal(f.time.queue.length,1,'one pending bot move');
        f.time.run(1);
      }
    }
    assert.equal(f.room.durak.phase,'end');
    assert.deepEqual(f.bad.filter(([s])=>s!=='H'),[],'bots never make illegal moves');
    assert.equal(f.wins.length,1);
  }
});

test('Bots | durak: the human leaving ends a bot table; stale timers do nothing',()=>{
  const f=durakTable();
  f.act('join');f.act('bot');f.act('bot');f.act('start');
  const d=f.room.durak;
  f.engine.durakLeave(f.room,f.human);
  assert.equal(f.room.durak,null);
  f.time.run();
  assert.equal(f.room.durak,null);
  assert.equal(d.phase,'play');
});

test('Bots | durak: saves trumps, throws in counted cards, takes instead of burning an ace',()=>{
  const {durakBotChoose}=durakTable().engine;
  const base={trump:'6S',stock:20,pairs:[],taking:false,transfer:[],defendIndex:-1};
  // Leads the lowest non-trump, preferring a pair of equal ranks.
  let v={...base,defender:'X',hand:['7H','7D','6C','AS'],legal:[0,1,2,3]};
  assert.deepEqual(durakBotChoose(v,'B1',new Set(),()=>.5),{op:'play',card:0});
  // Defends a 6♥ with an ace of trumps? No: early in the deck it takes.
  v={...base,defender:'B1',hand:['AS'],pairs:[['6H',null]],defendIndex:0,legal:[0]};
  assert.deepEqual(durakBotChoose(v,'B1',new Set(),()=>.5),{op:'take'});
  // Beats with the cheapest same-suit card instead of a trump.
  v={...base,defender:'B1',hand:['9H','KH','7S'],pairs:[['8H',null]],defendIndex:0,legal:[0,1,2]};
  assert.deepEqual(durakBotChoose(v,'B1',new Set(),()=>.5),{op:'play',card:0});
  // Throws in a high card only when every higher card of the suit is gone.
  v={...base,defender:'X',hand:['KD'],pairs:[['KH','AH']],legal:[0]};
  assert.deepEqual(durakBotChoose(v,'B1',new Set(),()=>.5),{op:'pass'});
  assert.deepEqual(durakBotChoose(v,'B1',new Set(['AD']),()=>.5),{op:'play',card:0});
});

function pokerTable(bots){
  const code=between('function pokerBest(','// End of club poker module.');
  const time=clock(),awards=[],bad=[];
  const human={seat:'H',name:'Хозяин',ws:{readyState:1}};
  const room={people:new Set([human]),play:'hq'};
  const mod=new Function('require','send','bad','clubResult','setTimeout',code+
    '\nreturn {poker,pokerTable,pokerBotChoose,pokerStrength,pokerLeave};')(
    require,(p,m)=>{p.table=m.table},(p,t)=>bad.push([p.seat,t]),(r,k,s)=>awards.push(s),time.setTimeout);
  const act=(op,amount)=>mod.poker(room,human,{t:'poker',op,amount,rev:human.table?.rev});
  act('join');
  for(let i=0;i<bots;i++)act('bot');
  return {mod,room,human,time,awards,bad,act};
}

test('Bots | poker: bots join, never see other hole cards, play hands to the end',()=>{
  const f=pokerTable(3);
  assert.equal(f.human.table.players.length,4);
  assert.ok(f.human.table.actions.some(a=>a.op==='unbot'));
  for(let hand=0;hand<12;hand++){
    const t=f.room.poker;
    f.act(t.phase==='lobby'?'start':'next');
    let steps=0;
    while(f.room.poker.phase==='play'&&steps++<200){
      const t=f.room.poker;
      for(const x of t.players.filter(x=>x.user.bot)){
        const view=f.mod.pokerTable(t,x.user),json=JSON.stringify(view);
        assert.deepEqual(view.hand,x.cards);
        for(const o of t.players)if(o!==x)for(const c of o.cards||[])
          if(!t.board.includes(c))assert.ok(!json.includes('"'+c+'"'),'bot saw '+c);
      }
      if(t.actor==='H')f.act('call');
      else{assert.equal(f.time.queue.length,1);f.time.run(1)}
    }
    assert.equal(f.room.poker.phase,'end');
  }
  assert.deepEqual(f.bad.filter(([s])=>s!=='H'),[]);
  assert.ok(f.awards.length>=12);
  f.mod.pokerLeave(f.room,f.human);
  assert.equal(f.room.poker,null,'a table of bots alone closes');
});

test('Bots | poker: strength follows the cards, strong hands raise, weak hands fold to big bets',()=>{
  const {mod}=pokerTable(1);
  assert.ok(mod.pokerStrength(['AS','AH'],[])>mod.pokerStrength(['7C','2D'],[]));
  assert.ok(mod.pokerStrength(['AS','KS'],['AH','7D','2C'])>.6);
  assert.ok(mod.pokerStrength(['9S','8S'],['2S','5S','KD'])>=.42,'flush draw');
  const view=(hand,board,toCall)=>({hand,board,toCall,pot:100,bet:toCall,minRaise:40,maxRaise:1000,
    actions:[{op:'fold'},{op:'call'},{op:'raise'}]});
  assert.equal(mod.pokerBotChoose(view(['AS','AH'],[],20),()=>.5).op,'raise');
  assert.equal(mod.pokerBotChoose(view(['7C','2D'],['AH','KD','QS'],400),()=>.5).op,'fold');
  assert.equal(mod.pokerBotChoose(view(['7C','2D'],['AH','KD','QS'],0),()=>.5).op,'call');
});

test('Bots | chess: three levels play legal moves through the room handler',()=>{
  const src=between('// BEGIN CLUB CHESS','// END CLUB CHESS');
  const time=clock(),bad=[];
  const human={seat:'H',name:'Хозяин',ws:{readyState:1}};
  const room={play:'hq',people:new Set([human])},views={};
  const mod=new Function('require','send','bad','all','clubResult','setTimeout',src+
    '\nreturn {chess,chessBotMove,ClubChess};')(require,(p,m)=>{views[p.seat]=m.table},
    (p,t)=>bad.push([p.seat,t]),()=>{},()=>{},time.setTimeout);
  const act=(op,f={})=>mod.chess(room,human,{t:'chess',op,...f});
  for(const level of [1,2,3]){
    act('join');
    assert.ok(views.H.actions.some(a=>a.op==='bot'+level));
    act('bot'+level);
    assert.equal(views.H.players[1].bot,true);
    act('start');
    for(let ply=0;ply<40&&room.chess.phase==='play';ply++){
      const v=views.H;
      if(v.actor==='H'){
        const m=v.legal[Math.floor(random()*v.legal.length)];
        act('move',{...m,rev:v.rev});
      }else{assert.equal(time.queue.length,1);time.run(1)}
    }
    assert.ok(room.chess.history.length>=20||room.chess.phase==='end');
    act('leave');
    assert.equal(room.chess,null);
    time.run();
  }
  assert.deepEqual(bad,[]);
  // The search finds a free queen and a mate in one.
  const take=mod.chessBotMove('rnb1kbnr/pppp1ppp/8/4p3/3qP3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 3',2,()=>.99);
  assert.deepEqual(take,{from:'f3',to:'d4'});
  const mate=mod.chessBotMove('6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1',2,()=>.99);
  assert.deepEqual(mate,{from:'a1',to:'a8'});
});

test('Bots | pairs: turns alternate, the bot remembers only cards it saw face up',()=>{
  const src=server.slice(server.indexOf('function hqDeal('),server.indexOf('function pairsBot('));
  const {hqDeal,pairsBotPick}=new Function(src+'\nreturn {hqDeal,pairsBotPick}')();
  let s=hqDeal(null,{type:'new',bot:true},'A',1000);
  assert.equal(s.bot,true);assert.equal(s.turn,'you');
  assert.equal(hqDeal(s,{type:'pick',index:0},'Бот',1000,true),s,'bot waits for its turn');
  const deck=s.deck,a=0,miss=deck.findIndex((x,i)=>i&&x!==deck[0]);
  s=hqDeal(s,{type:'pick',index:a},'A',1000);
  s=hqDeal(s,{type:'pick',index:miss},'A',1000);
  assert.equal(s.turn,'bot');
  assert.equal(hqDeal(s,{type:'pick',index:3},'A',5000),s,'people wait while the bot plays');
  // The bot never peeks: with an empty memory it only picks free cards,
  // and with a remembered pair it takes it.
  const mind=new Map([[a,deck[a]]]);
  const twin=deck.findIndex((x,i)=>i!==a&&x===deck[a]);
  mind.set(twin,deck[twin]);
  s={...s,open:[]};
  assert.equal(pairsBotPick(s,mind,()=>.5),Math.min(a,twin));
  const blind=pairsBotPick({...s,open:[]},new Map(),()=>.5);
  assert.ok(blind>=0&&blind<12);
  let t=hqDeal({...s,lock:0},{type:'pick',index:a},'Бот',9000,true);
  t=hqDeal(t,{type:'pick',index:twin},'Бот',9000,true);
  assert.equal(t.botScore,100);assert.equal(t.score,0);assert.equal(t.turn,'bot');
});
