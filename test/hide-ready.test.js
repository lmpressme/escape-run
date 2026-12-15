'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const server=readFileSync(join(__dirname,'../server.js'),'utf8');
const code=server.slice(server.indexOf('function clubHideView('),server.indexOf('// BEGIN CLUB DURAK'));

// Isolate the production room handlers so the tests can advance the actual
// countdown timers without waiting minutes or changing other rooms' clocks.
function setup(t,n,memory=false){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.UTC(2026,0,1)});
  const users=Array.from({length:6},(_,i)=>({seat:i?'G'+i:'H',pos:{x:i,z:2,h:0,yaw:0}}));
  const r={play:'hq',people:new Set(users),owner:users[0],spots:{},locks:{}};
  const sent=[];
  const {clubHide,clubHideView,clubHideExit}=new Function('all','bad',code+
    '\nreturn {clubHide,clubHideView,clubHideExit}')(
    (_,m)=>{assert.equal(m.t,'hiding');sent.push(m.run)},(_,msg)=>assert.fail(msg));
  const view=()=>clubHideView(r);
  const act=(i,op,fields)=>{clubHide(r,users[i],{t:'hiding',op,...fields});return view()};
  const tick=ms=>{t.mock.timers.tick(ms);return view()};
  const exit=i=>{r.people.delete(users[i]);clubHideExit(r,users[i]);return view()};
  function start(){
    act(0,'invite',{memory});
    for(let i=1;i<n;i++)if(r.people.has(users[i]))act(i,'join');
    assert.deepEqual(act(1,'ready').ready,[]);
    const run=act(0,'start');
    assert.equal(run.phase,'hide');assert.deepEqual(run.ready,[]);
    return run;
  }
  start();
  return {act,exit,tick,view,start,sent};
}

for(const memory of [false,true]){
  const seek=memory?180:120,hide=memory?60:20;
  test('Hide ready | '+(memory?'memory':'classic')+' starts a full search as soon as the only hider is ready',t=>{
    const {act,tick,sent}=setup(t,2,memory);
    tick(1800);
    const before=sent.length;
    act(0,'ready',{seat:'G1'});act(2,'ready',{seat:'G1'});
    assert.equal(sent.length,before);
    const run=act(1,'ready');
    assert.equal(run.phase,'seek');assert.equal(run.left,seek);assert.deepEqual(run.ready,[]);
    assert.equal(sent.length,before+1);
    tick(1000);
    assert.equal(act(1,'ready').left,seek-1);
    assert.equal(tick((seek-1)*1000-1).left,1);
    assert.equal(tick(1).phase,'end');
    assert.equal(tick(8000),null);
  });

  test('Hide ready | '+(memory?'memory':'classic')+' partial readiness never changes the deadline',t=>{
    const {act,tick,sent}=setup(t,6,memory);
    tick(3200);
    const run=act(1,'ready',{seat:'G5'});
    assert.equal(run.left,hide-3);assert.deepEqual(run.ready,['G1']);
    const before=sent.length;
    for(let i=0;i<10;i++)act(1,'ready');
    assert.equal(sent.length,before);
    for(let i=2;i<=4;i++)act(i,'ready');
    const late=tick(hide*1000-3201);
    assert.equal(late.phase,'hide');assert.equal(late.left,1);
    assert.deepEqual(late.ready,['G1','G2','G3','G4']);
    const next=tick(1);
    assert.equal(next.phase,'seek');assert.equal(next.left,seek);
    assert.deepEqual(act(5,'ready'),next);
  });
}

test('Hide ready | a masked player retains the prop when the last unready participant exits',t=>{
  const {act,exit,view,start}=setup(t,4,true);
  act(1,'morph',{kind:'chair',yaw:1});
  act(1,'ready');act(2,'ready');
  assert.deepEqual(act(2,'leave').ready,['G1']);
  assert.equal(view().phase,'hide');
  const run=exit(3);
  assert.deepEqual(run.players,['H','G1']);assert.equal(run.phase,'seek');
  assert.equal(run.left,180);assert.deepEqual(run.props.G1,{kind:'chair',yaw:1});
  assert.equal(act(0,'leave').phase,'end');
  assert.equal(start().seeker,'G1');
  assert.equal(act(1,'ready').phase,'hide');
  assert.deepEqual(act(0,'ready').ready,['H']);
  assert.equal(exit(1).phase,'end');
});

test('Hide ready | all hiders can skip together, but the organizer leaving ends the round',t=>{
  const {act,start}=setup(t,3);
  act(1,'ready');
  assert.equal(act(2,'ready').phase,'seek');
  act(0,'leave');
  assert.equal(start().seeker,'G1');
  assert.equal(act(2,'leave').phase,'hide');
  assert.equal(act(0,'leave').phase,'end');
});

test('Hide ready | the last hider disconnecting cannot trigger an empty search',t=>{
  const {exit,sent}=setup(t,2);
  assert.equal(exit(1).phase,'end');
  assert.ok(!sent.some(m=>m.phase==='seek'));
});
