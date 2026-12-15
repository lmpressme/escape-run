'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const vm=require('node:vm');
const html=readFileSync(join(__dirname,'../client/index.html'),'utf8');
const part=(a,b)=>{
  const i=html.indexOf(a),j=html.indexOf(b,i);
  assert.ok(i>=0&&j>i,'Missing '+a);
  return html.slice(i,j);
};
const THREE={};
const library=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(m=>m[1].slice(0,140).includes('Three.js Authors'));
vm.runInNewContext(library[1],{exports:THREE,module:{exports:THREE}});
const effects=new vm.Script([
  part('const sceneFoley=(()=>{','function getAudio('),
  part(' let impacts=null;',' const modes={hq:'),
  part(' function tap(m){',' function catchWho(')
].join('\n'));
const close=(value,expected)=>assert.ok(Math.abs(value-expected)<1e-6,value+' ≠ '+expected);

// Run the actual Foley decoder and sample scheduling. Only the physical
// WebAudio output and the performance clock are replaced.
function setup(){
  const heard=[];
  const node=props=>({connect(v){this.out=v},...props});
  class AudioContext {
    state='running';
    currentTime=10;
    createBuffer(ch,n,hz){
      const data=new Float32Array(n);
      return {getChannelData:()=>data,sampleRate:hz};
    }
    createBiquadFilter(){return node({frequency:{},gain:{}})}
    createStereoPanner(){return node({pan:{}})}
    createGain(){
      return node({gain:{setValueAtTime(){},linearRampToValueAtTime(v){if(v)this.peak=v}}});
    }
    createBufferSource(){
      return node({playbackRate:{},stop(){},start(t,offset,length){
        const g=this.out,pan=g.out.pan?.value||0,mix=g.out.pan?g.out.out:g.out;
        const hz=this.buffer.sampleRate;
        const data=this.buffer.getChannelData(0).subarray(Math.round(offset*hz),Math.round((offset+length)*hz));
        heard.push({pan,delay:t-10,volume:g.gain.peak,offset,bus:mix.out.id,rate:this.playbackRate.value,
          audible:data.length===Math.round(length*hz)&&data.some(v=>Math.abs(v)>.1)});
      }});
    }
  }
  const noop=()=>{};
  const api=vm.createContext({
    THREE,root:new THREE.Group(),performance:{now:()=>1000},atob,heard,
    audioCtx:null,window:{AudioContext},volumeBus:(_,id)=>({id}),
    player:{x:0,z:0,yaw:0},yOff:0,seat:'H',active:true,
    remotes:{G1:{goal:{},pos:{x:2,z:0,h:0}},G2:{}},sitting:noop,
    seated:false,townLift:{riding:false},blind:()=>false,cancelHand:noop,point:noop,
    frameTown:()=>false,grounded:true,motion:{},force:{},GRAV:18,velY:0,punch:1,kick:1,rear:0,ouch:0
  });
  effects.runInContext(api);
  return api;
}
const contact={seat:'H',to:'G1',dx:1,dz:0};
test('HQ impacts | only confirmed contact plays the sample, rear kick alone launches the recipient',()=>{
  const a=setup();
  a.tap({...contact,to:''});a.kicked({...contact,to:''});
  a.tap({...contact,to:'G2'}); // No remote position has arrived yet.
  assert.equal(a.heard.length,0);assert.equal(a.root.children.length,0);
  const incoming={...contact,seat:'G1',to:'H'};
  a.tap(incoming);
  assert.equal(a.ouch,1);
  a.kicked({...incoming,rear:false});
  assert.equal(a.rear,0);assert.equal(a.grounded,true);assert.equal(a.velY,0);
  a.kicked({...incoming,rear:true});
  assert.equal(a.rear,1);assert.equal(a.grounded,false);close(a.velY**2/(2*a.GRAV),.30);
  assert.equal(a.root.children.length,0);
  assert.equal(a.heard.length,3);
  for(const s of a.heard){
    close(s.delay,.062);assert.equal(s.pan,0);
    assert.ok(s.audible&&s.volume>0);assert.equal(s.bus,'effectsGain');
  }
  const [tap,side,rear]=a.heard;
  assert.equal(tap.offset,side.offset);assert.notEqual(tap.offset,rear.offset);
  assert.ok(rear.rate>tap.rate);
});

test('HQ impacts | camera-relative pan, distance falloff, observer and local echo timing',()=>{
  const a=setup(),pos=a.remotes.G1.pos;
  const listen=()=>{a.tap(contact);return a.heard.at(-1)};
  const right=listen();close(right.delay,.136);close(right.pan,.84);
  a.player.yaw=Math.PI;close(listen().pan,-.84);
  pos.x=0;pos.z=2;a.player.yaw=Math.PI/2;close(listen().pan,-.84);
  pos.z=9;assert.ok(listen().volume<right.volume);
  pos.z=15;const before=a.heard.length;listen();assert.equal(a.heard.length,before);
  pos.z=2;a.punch=1-.04/.42;close(listen().delay,.096);
  a.punch=.3;close(listen().delay,0);
  a.kick=.8;a.kicked({...contact,rear:true});close(a.heard.at(-1).delay,.062);
  assert.equal(a.kick,.8);
  a.kicked({...contact,seat:'G2',rear:true});close(a.heard.at(-1).delay,.174);
});

test('HQ impacts | real Three.js burst timing, bounded instance pool, expiry and resource disposal',()=>{
  const a=setup();
  a.kicked({...contact,rear:true});
  assert.equal(a.root.children.length,0);
  a.tap(contact);
  const mesh=a.root.children[0];
  assert.ok(mesh instanceof THREE.InstancedMesh);
  const start=1000+Math.round(a.heard.at(-1).delay*1000);
  a.updateImpacts(start-1);
  assert.equal(mesh.visible,false);assert.equal(mesh.count,0);
  a.updateImpacts(start);
  assert.equal(mesh.visible,true);assert.equal(mesh.count,8);
  const data=mesh.instanceMatrix.array,scale=data[0];
  close(data[12],2-.17);close(data[13],1.46);close(data[14],0);
  a.updateImpacts(start+180);
  assert.ok(data[0]>0&&data[0]<scale&&Math.abs(data[14])>.01);
  for(let i=0;i<9;i++)a.tap(contact);
  a.updateImpacts(start+190);
  assert.equal(a.root.children.length,1);assert.equal(mesh.count,48);
  assert.ok(data.every(Number.isFinite));
  a.updateImpacts(start+370);
  assert.equal(mesh.visible,false);assert.equal(mesh.count,0);
  let geometry=0,material=0;
  mesh.geometry.addEventListener('dispose',()=>geometry++);
  mesh.material.addEventListener('dispose',()=>material++);
  a.clearImpacts();a.clearImpacts();
  assert.equal(mesh.parent,null);assert.equal(a.root.children.length,0);
  assert.equal(geometry,1);assert.equal(material,1);
  a.tap(contact);assert.notEqual(a.root.children[0],mesh);a.clearImpacts();
});
