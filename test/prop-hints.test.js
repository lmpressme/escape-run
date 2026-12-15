'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const html=readFileSync(join(__dirname,'../client/index.html'),'utf8');
const start=html.indexOf(' function propAudioHints(){'),end=html.indexOf('\n }',start);
assert.ok(start>=0&&end>start,'Missing propAudioHints in client');
const source=new vm.Script(html.slice(start,end+3)+'\npropAudioHints()');
const chime=html.slice(html.indexOf('const CASE_LIBRARY=')).match(/"chime":"([^"]+)"/)[1];
const near=(v,n)=>assert.ok(Math.abs(v-n)<1e-5,v+' ≠ '+n);

function setup(){
  let now=0;
  const pans=[],notes=[],decoded=[];
  const node=props=>({...props,connect(out){this.out=out},disconnect(){this.closed=true}});
  const param=()=>({setTargetAtTime(value){this.value=value}});
  const ctx={
    get currentTime(){return now},
    decodeAudioData(bytes){decoded.push(Buffer.from(bytes));return Promise.resolve({duration:1})},
    createPanner(){
      const p=node({positionX:param(),positionY:param(),positionZ:param()});
      pans.push(p);return p;
    },
    createGain(){return node({gain:{setValueAtTime(){},linearRampToValueAtTime(v,t){this.fade=[v,t]}}})},
    createBufferSource(){return node({playbackRate:{},start(at){this.at=at;notes.push(this)},stop(at){this.end=at}})}
  };
  const api=source.runInNewContext({atob,performance:{now:()=>now*1000},CASE_LIBRARY:{chime},
    getAudio:()=>ctx,volumeBus:(_,id)=>({id})});
  const props={G1:{kind:'chair'},G2:{kind:'tree'}};
  const actors={G1:{goal:{},pos:{x:4,z:-2,h:5}},G2:{goal:{},pos:{x:-3,z:2,h:0}}};
  const sync=(fields={},seat='H')=>api.sync({phase:'seek',memory:true,seeker:'H',players:['H','G1'],
    left:180-Math.floor(now),props,caught:[],...fields},seat);
  const tick=(seconds,yaw=0)=>{now=seconds;api.tick({x:1,z:2,yaw},5,actors)};
  return {api,pans,notes,decoded,actors,props,sync,tick};
}

test('Prop hints | only the memory seeker hears a disguised player with a known position',async()=>{
  const a=setup();
  for(const [fields,me] of [[{memory:false}],...['invite','hide','end'].map(phase=>[{phase}]),[{},'G1'],[{},'G2']]){
    a.sync(fields,me);await Promise.resolve();a.tick(20);
  }
  assert.equal(a.decoded.length,0);
  a.sync({props:{}});await Promise.resolve();a.tick(20);
  assert.equal(a.decoded[0].toString('ascii',0,3),'ID3');
  a.actors.G1.goal=null;a.sync();a.tick(21);assert.equal(a.notes.length,0);
  a.actors.G1.goal={};a.tick(22);assert.ok(a.notes.length>0);
  a.sync({props:{}});assert.ok(a.pans[0].closed&&a.notes.every(n=>n.closed));
  a.tick(40);assert.equal(a.pans.length,1);
});

test('Prop hints | six-second positional melody every twenty seconds without duplicate scheduling',async()=>{
  const {sync,tick,pans,notes,api}=setup();
  sync();await Promise.resolve();tick(19.999);assert.equal(pans.length,0);
  tick(20);sync();tick(20.1);
  assert.equal(pans.length,1);assert.equal(notes.length,8);
  const p=pans[0];
  assert.equal(p.distanceModel,'inverse');assert.equal(p.out.out.id,'effectsGain');
  near(p.positionX.value,3);near(p.positionY.value,-.85);near(p.positionZ.value,-4);
  assert.ok(notes.every(n=>n.out===p&&n.buffer&&n.at>=20&&n.at<26&&n.end===26));
  assert.deepEqual(p.out.gain.fade,[0,26]);
  tick(21,Math.PI/2);sync();tick(21.5,Math.PI/2);
  near(p.positionX.value,4);near(p.positionZ.value,3);
  tick(25.99);assert.ok(!p.closed);assert.equal(notes.length,8);
  tick(26);assert.ok(p.closed&&p.out.closed&&notes.every(n=>n.closed));
  tick(39.999);assert.equal(pans.length,1);
  tick(40);assert.equal(pans.length,2);assert.equal(notes.length,16);
  tick(180);assert.ok(pans[1].closed);assert.equal(pans.length,2);
  api.clear();api.clear();
});

test('Prop hints | hiders have staggered notes and separate voices, stopped by capture or exit',async()=>{
  const {sync,tick,pans,notes,api}=setup(),players=['H','G1','G2'];
  sync({players});await Promise.resolve();
  tick(16);assert.equal(pans.length,1);
  tick(20);assert.equal(pans.length,2);
  assert.ok(pans[0].positionX.value>0&&pans[1].positionX.value<0);
  assert.notEqual(notes[0].playbackRate.value,notes[8].playbackRate.value);
  sync({players,caught:['G1']});assert.ok(pans[0].closed&&!pans[1].closed);
  tick(21);assert.equal(pans.length,2);
  api.clear();assert.ok(notes.every(n=>n.closed));
  tick(40);assert.equal(pans.length,2);
});
