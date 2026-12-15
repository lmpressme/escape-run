'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {randomBytes}=require('node:crypto');
const {on,once}=require('node:events');
const WebSocket=require('ws');
const limits={timeout:10000};
const hide=(op,fields)=>({t:'hiding',op,...fields});
const morph=(kind,yaw=0)=>hide('morph',{kind,yaw});
const pose=(x=9,z=2,h=0,yaw=0)=>({t:'pose',x,z,h,yaw});

// Exercise the real /hq endpoint, advancing only this server's game clock.
async function room(t){
  const child=spawn(process.execPath,['-e',`
    const clock=require('node:test').mock.timers;
    clock.enable({apis:['Date','setTimeout'],now:Date.UTC(2026,0,2,12)});
    const app=require(process.argv[1]).createServer();
    process.on('message',ms=>{clock.tick(ms);process.send('tick')});
    app.listen(0,'127.0.0.1',()=>process.send(app.address().port));
  `,require.resolve('../server.js')],{stdio:['ignore','ignore','inherit','ipc']});
  const peers=[];
  t.after(async()=>{
    for(const p of peers)p.ws.terminate();
    if(child.exitCode===null&&child.kill())await once(child,'exit',{signal:AbortSignal.timeout(3000)});
  });
  const [port]=await once(child,'message',{signal:t.signal}),addr='127.0.0.1:'+port;
  async function collect(first=0){
    const own=await peers[first].read();
    const lists=await Promise.all(peers.map((p,i)=>i===first?own:p.read()));
    const views=lists.map(list=>list.filter(m=>m.t==='hiding').map(m=>m.run));
    for(const view of views)assert.deepEqual(view,views[0]);
    return {run:views[0].at(-1),changes:views[0].length,lists};
  }
  async function act(i,...messages){
    messages.forEach(peers[i].send);
    return collect(i);
  }
  async function tick(ms){
    const ack=once(child,'message',{signal:t.signal});
    child.send(ms);await ack;
    return collect();
  }
  let code;
  for(let i=0;i<3;i++){
    const ws=new WebSocket('ws://'+addr+'/hq',{origin:'http://'+addr});
    const stream=on(ws,'message',{signal:t.signal,close:['close']});
    const send=m=>ws.send(JSON.stringify(m));
    async function read(){
      // The sync acknowledgement follows every earlier action on this socket.
      send({t:'watch',channel:''});
      const list=[];
      for(;;){
        const {value,done}=await stream.next();
        assert.ok(!done,'Disconnected while waiting for memory round state');
        const m=JSON.parse(value[0].toString());
        if(m.t==='sync')return list;
        list.push(m);
      }
    }
    peers.push({ws,send,read});
    await once(ws,'open',{signal:t.signal});
    send({t:'hi',club:true,key:randomBytes(32).toString('hex'),name:'Гость '+i});
    const home=(await read()).find(m=>m.t==='home');
    if(!i)code=home.code;else await act(i,{t:'join',code});
  }
  await act(0,{t:'launch'});
  async function start(count=3){
    const {run}=await act(0,hide('invite',{memory:true}));
    assert.equal(run.memory,true);
    for(let i=1;i<count;i++)await act(i,hide('join'));
    assert.equal((await act(1,pose(),morph('tree'))).changes,0);
    const start=(await act(0,hide('start'))).run;
    assert.equal(start.phase,'hide');assert.equal(start.left,60);
    assert.deepEqual(start.props,{});
  }
  return {act,tick,start};
}

test('Memory | opt-in, server-owned disguise, throttled rotation, movement and activity',limits,async t=>{
  const {act,tick,start}=await room(t);
  await start(2);
  for(const i of [0,2])assert.equal((await act(i,pose(),morph('tree'))).changes,0);
  assert.equal((await act(1,morph('car'),morph('tree','0'))).changes,0);
  const {run}=await act(1,{...morph('chair',1),seat:'H',x:0});
  assert.deepEqual(run.props,{G1:{kind:'chair',yaw:1}});
  const rotations=Array.from({length:45},(_,i)=>morph('sofa',i*.05));
  assert.equal((await act(1,pose(9.25),...rotations)).changes,0);
  const flush=await tick(100);
  assert.equal(flush.changes,1);
  assert.deepEqual(flush.run.props,{G1:{kind:'sofa',yaw:2.2}});
  assert.deepEqual((await act(1,pose(9.26))).run.props,{});
  for(const action of [morph(''),{...pose(),point:true},{t:'bonk'},{t:'kick'},pose(9,2,.3)]){
    await tick(110);
    assert.equal((await act(1,pose(),morph('bush'))).run.props.G1.kind,'bush');
    assert.deepEqual((await act(1,action)).run.props,{});
  }
  await tick(110);
  await act(1,pose(11.965,2),morph('tree'));
  assert.deepEqual((await act(1,{t:'sit',id:'desk1'})).run.props,{});
  await tick(110);
  assert.equal((await act(1,morph('tree'))).changes,0);
});

test('Memory | reveal is permanent, only three valid seeker contacts catch each runner',limits,async t=>{
  const {act,tick,start}=await room(t);
  await start();
  await act(1,pose(),morph('tree'));
  await act(2,pose(10,2));
  const guess=hide('reveal',{to:'G1'}),tap={t:'bonk',to:'G1',left:true};
  assert.equal((await act(0,pose(9,3),guess,tap)).changes,0);
  assert.equal((await tick(59999)).run.left,1);
  const seek=(await tick(1)).run;
  assert.equal(seek.phase,'seek');assert.equal(seek.left,180);
  assert.equal(seek.props.G1.kind,'tree');
  assert.deepEqual(seek.revealed,[]);assert.deepEqual(seek.hits,{});
  for(const type of ['kick','bonk']){
    const {lists,changes}=await act(2,pose(9,3),{t:type,to:'G1'});
    assert.equal(changes,0);
    for(const list of lists)assert.equal(list.find(m=>m.t===type).to,'');
    await tick(650);
  }
  assert.equal((await act(2,guess)).changes,0);
  assert.equal((await act(0,pose(9,3,5),guess,tap,pose(9,3,0,Math.PI),guess,tap,pose(9,5.4),guess)).changes,0);
  await tick(600);
  const found=await act(0,pose(9,5),guess);
  assert.deepEqual(found.run.caught,[]);assert.deepEqual(found.run.props,{});
  assert.deepEqual(found.run.revealed,['G1']);assert.deepEqual(found.run.hits,{G1:0});
  for(const list of found.lists)assert.equal(list.find(m=>m.t==='hiding'&&m.op==='reveal')?.to,'G1');
  assert.equal((await act(0,guess,hide('catch',{to:'G1'}),tap)).changes,0);
  assert.equal((await act(1,morph('bush'))).changes,0);
  const first=await act(0,pose(9,3),tap,tap);
  assert.deepEqual(first.run.hits,{G1:1});assert.equal(first.changes,1);
  for(const list of first.lists)assert.equal(list.find(m=>m.t==='bonk').left,true);
  await tick(600);
  assert.equal((await act(2,tap)).changes,0);
  assert.equal((await act(0,pose(9,3,0,Math.PI),tap)).changes,0);
  await tick(600);
  const next=await act(0,pose(9,3),{t:'kick',to:'G1'});
  assert.deepEqual(next.run.hits,{G1:2});assert.deepEqual(next.run.caught,[]);
  await tick(600);
  assert.equal((await act(0,{t:'kick',to:'G1'})).changes,0,'kick cooldown');
  await tick(600);
  const third=await act(0,tap);
  assert.deepEqual(third.run.hits,{G1:3});assert.deepEqual(third.run.caught,['G1']);
  assert.equal(third.run.phase,'seek');
  await tick(600);assert.equal((await act(0,tap)).changes,0);
  assert.equal((await act(2,pose(10,2),morph('sofa'))).run.props.G2.kind,'sofa');
  const other={t:'bonk',to:'G2'};
  await tick(650);
  const direct=await act(0,pose(10,3),other);
  assert.deepEqual(direct.run.revealed,['G1','G2']);assert.deepEqual(direct.run.props,{});
  assert.deepEqual(direct.run.hits,{G1:3,G2:1});
  for(const list of direct.lists){
    assert.equal(list.find(m=>m.t==='hiding'&&m.op==='reveal')?.to,'G2');
    assert.equal(list.find(m=>m.t==='bonk').left,false);
  }
  await tick(500);await act(0,other);await tick(500);
  const end=await act(0,other);
  assert.equal(end.run.phase,'end');assert.deepEqual(end.run.props,{});
  assert.deepEqual(end.run.caught,['G1','G2']);assert.deepEqual(end.run.hits,{G1:3,G2:3});
  for(const list of end.lists)assert(!list.some(m=>m.t==='duel'));
});

test('Memory | direct kick, departing runner cleanup, classic catch remains a single action',limits,async t=>{
  const {act,tick,start}=await room(t);await start();
  await act(1,pose(),morph('chair'));await act(1,hide('ready'));await act(2,hide('ready'));
  const hit=await act(0,pose(9,3),{t:'kick',to:'G1'});
  assert.deepEqual(hit.run.hits,{G1:1});assert.deepEqual(hit.run.revealed,['G1']);
  assert.equal((await act(1,morph('tree'))).changes,0);
  const remaining=(await act(1,hide('leave'))).run;
  assert.deepEqual(remaining.hits,{});assert.deepEqual(remaining.revealed,[]);
  await act(0,hide('leave'));await tick(8100);
  await act(0,hide('invite'));await act(1,hide('join'));
  const {run}=await act(0,hide('start'));
  const [seeker,runner]=run.seeker==='H'?[0,1]:[1,0],to=runner?'G1':'H';
  await act(runner,pose(),hide('ready'));
  assert.equal((await act(seeker,pose(9,3),hide('reveal',{to}))).changes,0);
  const done=await act(seeker,hide('catch',{to}));
  assert.equal(done.run.phase,'end');assert.deepEqual(done.run.caught,[to]);
  assert(!done.run.revealed&&!done.run.hits);
});

test('Memory | every world has four distinct disguises and refuses those from other worlds',limits,async t=>{
  const {act,tick,start}=await room(t);
  for(const map of ['market','maze','dust','town']){
    await act(0,{t:'travel',map});await start();
    const kinds=map==='town'?['chair','sofa','bush','tree']:[1,2,3,4].map(i=>map+i);
    const invalid=map==='town'?'dust1':'chair';
    // The server alternates seekers, so use the third player where applicable.
    const state=(await tick(1000)).run;
    const hider=state.seeker==='G1'?2:1;
    assert.equal((await act(hider,pose(),morph(invalid),morph(map+'5'),morph(map+'0'))).changes,0);
    for(const kind of kinds){
      await tick(110);
      const choice=await act(hider,morph(kind));
      assert.equal(choice.run.props['G'+hider].kind,kind);
    }
    await act(0,hide('leave'));
  }
});

test('Memory | participant exit, timeout and a fresh classic round clear all disguises',limits,async t=>{
  const {act,tick,start}=await room(t);
  await start();
  await act(2,pose(),morph('chair'));
  assert.deepEqual((await act(2,hide('leave'))).run.props,{});
  await tick(60000);
  await act(1,morph('bush'));
  const last=(await tick(179999)).run;
  assert.equal(last.left,1);assert.equal(last.props.G1.kind,'bush');
  const timeout=(await tick(1)).run;
  assert.equal(timeout.phase,'end');assert.deepEqual(timeout.props,{});
  await act(0,hide('invite'));await act(1,hide('join'));
  const classic=(await act(0,hide('start'))).run;
  assert.equal(classic.left,20);assert.ok(!classic.memory&&!classic.props);
  assert.equal((await act(0,pose(),morph('tree'))).changes,0);
  assert.equal((await tick(20000)).run.left,120);
});
