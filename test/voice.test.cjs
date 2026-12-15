// Browser audio and visibility are simulated. These tests never open the microphone.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');
const from='const roomVoice=(()=>{',to='return {bind,host,guest,leave,status,packet,capability,silence};';
const page=readFileSync(require('node:path').join(__dirname,'../client/index.html'),'utf8');
const body=page.slice(page.indexOf(from),page.indexOf('})();',page.indexOf(to))+5);
assert.ok(body.length>17000);
const settle=()=>new Promise(ok=>setImmediate(ok));
function fresh(){
  class Events{
    constructor(){this.events={}}
    addEventListener(k,f){(this.events[k]??=[]).push(f)}
    emit(k,e={}){for(const f of this.events[k]||[])f(e)}
    on(...a){this.addEventListener(...a)}
    off(){}
  }
  function el(){
    return Object.assign(new Events(),{
      dataset:{},style:{setProperty(){}},classList:{toggle(){}},value:85,
      setAttribute(){},appendChild(e){e.parentNode=this},insertBefore(e){e.parentNode=this}
    });
  }
  const els={},w=new Events(),d=new Events(),out=[],timers=new Map(),nodes=[];
  let time=1000,seq=0,requests=0,track,ctx,grant;
  const later=(f,ms)=>{timers.set(++seq,{f,ms});return seq};
  const port=()=>({connect(){},disconnect(){},getFloatTimeDomainData(){},gain:{}});
  Object.assign(d,{hidden:false,body:el(),getElementById:id=>els[id]??=el(),querySelector:()=>null,createElement:el});
  w.AudioContext=class{
    constructor(){ctx=this;this.state='running';this.sampleRate=48000;this.resumes=0}
    close(){this.state='closed';return Promise.resolve()}
    resume(){this.resumes++;this.state='running';return Promise.resolve()}
    createMediaStreamSource(){return port()}
    createAnalyser(){return port()}
    createGain(){return port()}
    createScriptProcessor(){const p=port();nodes.push(p);return p}
  };
  const input={getUserMedia(){
    requests++;
    track={enabled:true,readyState:'live',stop(){this.readyState='ended'}};
    const t=track,stream={getAudioTracks:()=>[t],getTracks:()=>[t]};
    if(!input.defer)return Promise.resolve(stream);
    return new Promise(resolve=>{grant=()=>resolve(stream)});
  }};
  const crypto={getRandomValues:a=>a,subtle:{
    generateKey:async()=>({}),exportKey:async()=>new Uint8Array(65),
    importKey:async()=>({}),deriveKey:async()=>({}),encrypt:async(a,b,v)=>v
  }};
  const box={document:d,window:w,addEventListener:w.addEventListener.bind(w),crypto,isTouch:false,
    navigator:{mediaDevices:input},MutationObserver:class{observe(){}},setTimeout:later,clearTimeout:n=>timers.delete(n),
    setInterval(){},clearInterval(){},performance:{now:()=>time},btoa,atob,TextEncoder,TextDecoder};
  const voice=vm.runInNewContext(body+'\nroomVoice;',box);
  const host=Object.assign(new Events(),{gameRoom:'host'}),entries=[1,2].map(i=>({
    id:'G'+i,voice:1,conn:{peer:'guest'+i,open:true,netV:1,viaRelay:i===2,send(m){out.push({i,m})}}
  }));
  voice.bind(host);voice.host(host,entries,'runner');
  const key=k=>w.emit(k,{code:'KeyV',preventDefault(){},stopImmediatePropagation(){}});
  return {voice,out,els,w,d,input,nodes,entries,ctx,host,Events,grant:()=>grant(),
    track:()=>track,requests:()=>requests,advance:ms=>time+=ms,down:()=>key('keydown'),up:()=>key('keyup'),
    tap:async()=>{key('keydown');key('keyup');await settle()},
    hide:()=>{d.hidden=true;d.emit('visibilitychange')},show:()=>{d.hidden=false;d.emit('visibilitychange')},
    flush(){for(const [id,t] of timers)if(t.ms===19){timers.delete(id);t.f()}},
    sample(){nodes.at(-1).onaudioprocess({inputBuffer:{getChannelData:()=>new Float32Array(1920).fill(.25)}})}
  };
}
test('tap V stays live on a different Space; audio resumes and stalled capture recovers',async()=>{
  const a=fresh();await a.tap();a.w.emit('blur');a.hide();a.sample();
  assert.equal(a.voice.status().mic,'live');assert.equal(a.track().enabled,true);
  assert.ok(a.out.some(x=>x.m.t==='voiceFrame'&&x.m.format===1));
  a.ctx.state='interrupted';a.ctx.onstatechange();assert.equal(a.ctx.resumes,1);
  a.advance(2000);a.ctx.state='suspended';a.show();a.w.emit('focus');
  assert.equal(a.ctx.resumes,2);assert.equal(a.nodes.length,2);
  assert.equal(a.nodes[0].onaudioprocess,null);a.sample();
  assert.equal(a.requests(),1);assert.equal(a.voice.status().mic,'live');
});
test('click latch, voluntary mute, spy silence, full stop and room exit are preserved',async()=>{
  const a=fresh();a.els.voiceMic.onclick();await settle();a.hide();a.show();
  assert.equal(a.voice.status().mic,'live');await a.tap();a.hide();a.show();
  assert.equal(a.voice.status().mic,'muted');assert.equal(a.track().enabled,false);
  await a.tap();a.voice.silence(true);a.hide();a.show();a.w.emit('focus');
  assert.equal(a.voice.status().mic,'muted');a.voice.silence(false);
  await a.tap();a.els.voiceStop.onclick();a.hide();a.show();assert.equal(a.voice.status().mic,'off');
  assert.equal(a.track().readyState,'ended');assert.equal(a.requests(),1);
  await a.tap();a.w.emit('pagehide');a.w.emit('pageshow');assert.equal(a.voice.status().joined,false);
  assert.equal(a.track().readyState,'ended');assert.equal(a.requests(),2);
});
test('hold V stops on blur, hide or normal release; late permission cannot start a mic',async()=>{
  for(const release of [a=>a.w.emit('blur'),a=>a.hide(),a=>a.up()]){
    const a=fresh();a.down();await settle();a.advance(500);release(a);a.up();a.show();a.w.emit('focus');
    assert.equal(a.voice.status().mic,'muted');assert.equal(a.track().enabled,false);
  }
  const b=fresh();b.input.defer=true;await b.tap();assert.equal(b.voice.status().mic,'pending');
  b.hide();b.grant();await settle();b.show();assert.equal(b.voice.status().mic,'off');
  assert.equal(b.track().readyState,'ended');
});
test('hidden host relays other guests without waiting for background timers',async()=>{
  const a=fresh(),[sender,receiver]=a.entries;
  await settle();await a.voice.packet(receiver.conn,{t:'voiceKey',pub:btoa('x'.repeat(65))},receiver);
  await settle();
  const relay=n=>a.voice.packet(sender.conn,{t:'voiceFrame',format:1,n,data:btoa('a'.repeat(640))},sender);
  const packets=()=>a.out.filter(x=>x.i===2&&x.m.t==='voiceBox').length;
  await relay(1);assert.equal(packets(),0);a.hide();await settle();assert.equal(packets(),1);
  await relay(2);await relay(3);await settle();assert.equal(packets(),3);
  a.flush();await settle();assert.equal(packets(),3);
  a.show();await relay(4);assert.equal(packets(),3);a.flush();await settle();assert.equal(packets(),4);
  assert.equal(a.requests(),0);
});
test('an unplugged mic is never silently reacquired on focus',async()=>{
  const a=fresh();await a.tap();a.hide();
  a.track().readyState='ended';a.track().onended();a.show();a.w.emit('focus');a.track().onunmute();
  assert.equal(a.voice.status().mic,'off');assert.equal(a.requests(),1);
});
test('a paused remote audio element resumes without any local mic access',async()=>{
  const a=fresh();
  a.entries[0].voice=0;a.voice.host(a.host,a.entries,'runner');
  const token=a.out.find(x=>x.m.t==='voiceRoster').m.token;
  const call=Object.assign(new a.Events(),{peer:'guest1',metadata:{pobegVoice:token},answer(){}});
  let plays=0;
  const audio={play:async()=>{plays++;audio.paused=false}};
  a.d.createElement=()=>audio;a.host.emit('call',call);
  call.emit('stream',{getAudioTracks:()=>[{}],getVideoTracks:()=>[]});
  await settle();assert.equal(plays,1);
  a.hide();audio.paused=true;a.show();await settle();
  assert.equal(plays,2);assert.equal(a.requests(),0);
});
