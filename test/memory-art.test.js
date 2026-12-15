'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs'),{join}=require('node:path');
const html=readFileSync(join(__dirname,'../client/index.html'),'utf8');
const T={};
const three=html.split('\n').find(line=>line.startsWith('!function(t,e){"object"==typeof exports'));
new Function('exports','module',three)(T,{exports:T});
function part(a,b){
 const i=html.indexOf(a),j=html.indexOf(b,i);
 assert.ok(i>=0&&j>i,'missing '+a);
 return html.slice(i,j);
}
// Real Three.js buffers, atlas UVs, transforms and batching. Suppress only
// canvas rasterisation and room/texture construction in this CPU test.
function setup(){
 const empty=()=>{},grad=()=>({addColorStop:empty});
 const ctx=new Proxy({createLinearGradient:grad,createRadialGradient:grad},{get:(v,key)=>v[key]||empty});
 const document={createElement:()=>({getContext:()=>ctx})};
 return new Function('T','THREE','document',`
   const story={active:false},townGlass=()=>new T.MeshBasicMaterial();
   let selectedMap='dust',lightingStarts=0;
   function townFinish(n,r,d,o){return new T.MeshStandardMaterial(o)}
   function townContact(){return new T.Texture()}
   function townLighting(){lightingStarts++;return ()=>{}}
   ${part('const Art=(()=>{','// Floor contact, kinetic field')}
   ${part('const memoryTownSurfaces=','function townHorizon(')}
   return {make:makeMemoryProp,release:disposeMemoryProp,model:townModel,plant:townNursery,
      switchTo:map=>selectedMap=map,lights:()=>lightingStarts};
 `)(T,T,document);
}
const kinds=['chair','sofa','bush','tree'];
const bounds=g=>new T.Box3().setFromObject(g).getSize(new T.Vector3()).toArray();
function meshes(g){const a=[];g.traverse(m=>{if(m.isMesh)a.push(m)});return a}
test('Memory | the live controller swaps all four disguises, hides the avatar and restores it',()=>{
 const api=setup();
 const controller=new Function('root','seat','remotes','player','yOff','run','makeMemoryProp','disposeMemoryProp',`
   const masks=new Map();
   ${part('function releaseMask(id){','function memoryCatch(peers){')}
   return {updateMasks,clearMasks,masks};
 `);
 // Run the same authoritative snapshots on the owner, seeker and a bystander.
 const run={memory:true,seeker:'H',phase:'hide',props:{}};
 const pos={x:4,z:8,h:5};
 const clients=['G1','H','G2'].map(seat=>{
   const root=new T.Group(),avatar=new T.Group(),body=new T.Mesh();
   avatar.add(body);
   const remotes={};
   if(seat!=='G1'){
     remotes.G1={goal:{...pos},pos,group:avatar};
     root.add(avatar);
   }
   const controls=controller(root,seat,remotes,pos,pos.h,run,api.make,api.release);
   const visible=()=>{const a=[];root.traverseVisible(m=>{if(m.isMesh)a.push(m)});return a};
   return {seat,...controls,visible,body};
 });
 for(const [i,kind] of kinds.entries()){
   const yaw=i*Math.PI/2;
   run.props.G1={kind,yaw};
   if(i===2)run.phase='seek';
   for(const client of clients){
     const previous=client.masks.get('G1')?.mesh;
     client.updateMasks();
     if(previous)assert.equal(previous.parent,null);
     const item=client.masks.get('G1');
     assert.equal(item.kind,kind);
     assert.deepEqual(item.mesh.position.toArray(),[pos.x,pos.h,pos.z]);
     assert.equal(item.mesh.rotation.y,yaw);
     client.updateMasks();
     assert.equal(client.masks.get('G1').mesh,item.mesh);
     const rendered=client.visible();
     assert.ok(rendered.length>0);
     assert.ok(!rendered.includes(client.body),'avatar leaked to '+client.seat);
     assert.deepEqual(rendered,meshes(item.mesh));
   }
 }
 for(const client of clients){
   client.clearMasks();
   client.clearMasks();
   assert.equal(client.masks.size,0);
   assert.deepEqual(client.visible(),client.seat==='G1'?[]:[client.body]);
   client.updateMasks();
 }
 delete run.props.G1;
 for(const client of clients){
   client.updateMasks();
   assert.equal(client.masks.size,0);
   assert.deepEqual(client.visible(),client.seat==='G1'?[]:[client.body]);
 }
});
test('Memory | all disguises work before the town loads and release independent buffers',()=>{
 const api=setup(),root=new T.Group();
 for(const kind of kinds){
   const a=api.make(kind),b=api.make(kind);
   root.add(a,b);
   const pieces=meshes(a);
   assert.equal(pieces.length,kind==='bush'?1:2);
   assert.ok(pieces.every(m=>m.castShadow&&m.receiveShadow));
   const size=bounds(a);
   if(kind==='tree'||kind==='bush'){
     const target=kind==='tree'?[5.66,6.06,5.377]:[2.327,1.301,2.314];
     assert.ok(size.every((n,j)=>Math.abs(n-target[j])<.002));
   }
   assert.ok(size.every(v=>Number.isFinite(v)&&v>0));
   assert.deepEqual(size,bounds(b));
   if(kind==='chair'||kind==='sofa'){
     assert.ok(Math.abs(size[0]-(kind==='chair'?1.101:3.033))<.003);
     assert.ok(Math.abs(size[1]-1)<.002&&Math.abs(size[2]-1.077)<.003);
   }
   let released=0,other=0;
   for(const m of pieces)m.geometry.addEventListener('dispose',()=>released++);
   for(const m of meshes(b))m.geometry.addEventListener('dispose',()=>other++);
   api.release(a);api.release(a);
   assert.equal(released,pieces.length);
   assert.equal(other,0);
   assert.equal(a.parent,null);
   api.release(b);
   assert.equal(root.children.length,0);
 }
 assert.equal(api.lights(),0);
});
test('Memory | chair and sofa are the original upholstery and metal feet, with live materials',()=>{
 const api=setup(),room=new T.Group();
 api.switchTo('town');api.model(room);
 assert.equal(api.lights(),1);
 let lost=0;
 for(const obj of room.children)obj.material.addEventListener('dispose',()=>lost++);
 for(const [kind,n] of [['chair',2254],['sofa',4059]]){
   const prop=api.make(kind),all=meshes(prop);
   assert.equal(all.reduce((a,m)=>a+m.geometry.attributes.position.count/3,0),n);
   for(const m of all){
     const source=room.children.find(obj=>obj.material===m.material);
     assert.ok(source);
     assert.notEqual(source.geometry,m.geometry);
     const attr=m.geometry.attributes;
     assert.ok(attr.uv&&attr.uv2&&attr.normal&&attr.color);
     for(let i=0;i<attr.position.count;i++){
       let x=attr.position.getX(i),z=attr.position.getZ(i);
       if(kind==='sofa')[x,z]=[-z-11.3915,x+9.2415];
       else{x-=9.7825;z+=11.492}
       assert.ok(Math.abs(attr.uv2.getX(i)-(.5+x/68))<1e-6&&Math.abs(attr.uv2.getY(i)-(.5+z/68))<1e-6);
     }
   }
   api.release(prop);
 }
 assert.equal(lost,0);assert.equal(api.lights(),1);
});
test('Memory | olive and shrub match every vertex and tint of the garden originals',()=>{
 const api=setup();
 api.switchTo('town');
 // Only species order affects the deterministic nursery RNG.
 const plan=[...Array.from({length:8},(_,j)=>[0,0,j%3?'olive':'palm',1]),
   ...Array.from({length:5},(_,j)=>[0,0,j%2?'bush':'olive',1]),
   [0,0,'pot',1],[0,0,'pot',1],[0,0,'palm',1],[-20.1,13.86,'olive',1.03],[0,0,'palm',1],[-9.4,26.9,'bush',1.25]];
 const garden=api.plant(new T.Group(),plan);
 for(const [kind,x,z] of [['tree',-20.1,13.86],['bush',-9.4,26.9]]){
   const prop=api.make(kind);
   assert.ok(meshes(prop).some(m=>m.customDepthMaterial?.map===m.material.map&&m.material.alphaTest>0));
   for(const m of meshes(prop)){
     const src=garden.children.find(s=>s.material===m.material).geometry.attributes;
     const dst=m.geometry.attributes;
     const rows=[];
     for(let i=0;i<src.position.count;i++)if(Math.abs(src.position.getX(i)-x)<5)rows.push(i);
     assert.equal(rows.length,dst.position.count);
     for(const [i,k] of rows.entries()){
       assert.ok(Math.abs(dst.position.getX(i)+x-src.position.getX(k))<.00001);
       assert.ok(Math.abs(dst.position.getZ(i)+z-src.position.getZ(k))<.00001);
       assert.equal(dst.position.getY(i),src.position.getY(k));
       for(const key of ['normal','uv','color']){
         const d=src[key].itemSize;
         for(let j=0;j<d;j++)assert.equal(dst[key].array[i*d+j],src[key].array[k*d+j]);
       }
     }
   }
   api.release(prop);
 }
});
