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

test('Memory | masked props require a deliberate catch, no melee hints or cross-floor capture',limits,async t=>{
  const {act,tick,start}=await room(t);
  await start();
  await act(1,pose(),morph('tree'));
  await act(2,pose(10,2));
  const guess=hide('catch',{to:'G1'});
  assert.equal((await act(0,pose(9,3),guess)).changes,0);
  assert.equal((await tick(59999)).run.left,1);
  const seek=(await tick(1)).run;
  assert.equal(seek.phase,'seek');assert.equal(seek.left,180);
  assert.equal(seek.props.G1.kind,'tree');
  for(const type of ['kick','bonk']){
    const {lists}=await act(0,{t:type,to:'G1'});
    for(const list of lists)assert.equal(list.find(m=>m.t===type).to,'');
    await tick(650);
  }
  assert.equal((await act(2,guess)).changes,0);
  assert.equal((await act(0,pose(9,3,5),guess,pose(9,3,0,Math.PI),guess,pose(9,5.4),guess)).changes,0);
  const found=(await act(0,pose(9,5),guess)).run;
  assert.deepEqual(found.caught,['G1']);assert.deepEqual(found.props,{});
  assert.equal((await act(1,morph('bush'))).changes,0);
  const other=hide('catch',{to:'G2'});
  assert.equal((await act(0,pose(10,5),other)).changes,0);
  assert.equal((await act(2,morph('sofa'))).run.props.G2.kind,'sofa');
  const end=(await act(0,other)).run;
  assert.equal(end.phase,'end');assert.deepEqual(end.props,{});
  assert.deepEqual(end.caught,['G1','G2']);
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
