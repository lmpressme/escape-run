'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');

// Use the bundled implementation in distribution tests. No browser or network required.
function fixture(){
  const near=path.join(__dirname,'drawing.js');
  const src=fs.readFileSync(fs.existsSync(near)?near:path.join(__dirname,'../client/index.html'),'utf8');
  const start=src.indexOf('function clubDraw(container,strokes,send){');
  const end=src.indexOf('\n}',start);
  assert.ok(start>=0&&end>start);
  let root,held,frame=0,shapes=0;
  const queue=new Map(),sent=[];
  const request=f=>{queue.set(++frame,f);return frame};
  function tick(){for(const [id,f] of queue){queue.delete(id);f()}}
  function button(dataset={}){
    const names=new Set();
    return {dataset,lastElementChild:{},setAttribute(k,v){this[k]=v},closest(){return this},
      classList:{add:k=>names.add(k),remove:k=>names.delete(k),contains:k=>names.has(k)}};
  }
  const palette=Array.from({length:6},(_,ink)=>button({ink:String(ink)}));
  const sizes=Array.from({length:3},(_,size)=>button({size:String(size)}));
  const ctx=new Proxy({},{get:(obj,key)=>(...args)=>{
    if(key==='stroke'||key==='fill')shapes++;
    for(const n of args)assert.ok(Number.isFinite(n));
  }});
  const canvas={
    setPointerCapture(id){held=id},
    releasePointerCapture(id){assert.equal(held,id);held=null;canvas.onlostpointercapture({pointerId:id})},
    hasPointerCapture:id=>id===held,
    getBoundingClientRect:()=>({left:5,top:3,width:500,height:250}),
    getContext:()=>ctx
  };
  const view={canvas,'.cd-undo':button(),'.cd-clear':button(),'.cd-prompt':button(),'.cd-idea':button()};
  view['.cd-idea'].classList.add('cd-idea');
  const document={createElement:()=>({
    style:{setProperty(){}},isConnected:true,remove(){this.isConnected=false},
    querySelector:q=>view[q],querySelectorAll:q=>q==='[data-ink]'?palette:sizes
  })};
  const create=new Function('document','requestAnimationFrame','cancelAnimationFrame',
    src.slice(start,end+2)+';return clubDraw')(document,request,id=>queue.delete(id));
  const panel=create({appendChild(o){root=o}},[],m=>sent.push(m));
  tick();
  return {canvas,palette,sizes,tick,panel,sent,view,queue,click:target=>root.onclick({target}),
    get held(){return held},get shapes(){return shapes}};
}
const ptr=(pointerId,x,y,isPrimary=true)=>({pointerId,clientX:x,clientY:y,isPrimary,button:0,preventDefault(){}});

test('Club drawing | long strokes stay within wire limits during simultaneous updates',t=>{
  const f=fixture(),{canvas:c,panel,click,palette,sizes,tick,sent}=f;
  t.after(()=>panel.dispose());
  click(palette[5]);click(sizes[2]);
  c.onpointerdown(ptr(1,5,3));
  c.onpointerdown(ptr(2,500,3));c.onpointermove(ptr(2,200,20));c.onpointerup(ptr(2,200,20));
  assert.equal(f.held,1);
  for(let i=0;i<3000;i++){
    c.onpointermove(ptr(1,5+.166*i,128+140*Math.sin(i*.02)));
    if(i%30===0)tick();
  }
  panel.update([{seat:'G4',ink:3,size:1,pts:[450,65,10,30]}]);tick();
  assert.equal(sent.length,0);
  c.onpointerup(ptr(1,600,500));tick();
  assert.equal(f.held,null);assert.equal(sent.length,1);
  const [line]=sent;
  assert.deepEqual([line.op,line.size,line.ink],['ink',3,5]);
  assert.deepEqual(line.pts.slice(0,2),[0,0]);assert.deepEqual(line.pts.slice(-2),[1000,1000]);
  assert.equal(line.pts.length,200);assert.ok(line.pts.every(x=>Number.isInteger(x)&&x>=0&&x<=1000));
  const before=f.shapes;
  panel.update([{...line,seat:'H'}]);tick();
  assert.equal(f.shapes,before+1);
});

test('Club drawing | local prompts, touch cancellation, dots, undo, clear confirmation and cleanup',t=>{
  const f=fixture(),{canvas:c,click,view,panel,tick,sent}=f;
  t.after(()=>panel.dispose());
  assert.equal(view['.cd-clear'].disabled,true);
  click(view['.cd-idea']);const prompt=view['.cd-prompt'].textContent;
  assert.ok(prompt);click(view['.cd-idea']);assert.notEqual(view['.cd-prompt'].textContent,prompt);
  c.onpointerdown(ptr(3,54,23));c.onpointercancel(ptr(3,54,23));c.onpointerup(ptr(3,54,23));tick();
  c.onpointerdown(ptr(4,255,128,false));c.onpointerup(ptr(4,255,128,false));
  assert.equal(sent.length,0);
  c.onpointerdown(ptr(5,255,128));c.onpointerup(ptr(5,255,128));tick();
  assert.deepEqual(sent[0].pts,[500,500]);
  panel.update([{...sent[0],seat:'H'}]);tick();
  click(view['.cd-undo']);tick();assert.deepEqual(sent[1],{op:'undo'});
  click(view['.cd-clear']);tick();assert.equal(sent.length,2);
  click(view['.cd-clear']);tick();assert.deepEqual(sent[2],{op:'clear'});
  c.onpointerdown(ptr(7,40,30));panel.dispose();panel.dispose();c.onpointerup(ptr(7,30,30));
  panel.update([]);tick();assert.equal(sent.length,3);
  assert.equal(f.held,null);assert.equal(f.queue.size,0);
});
