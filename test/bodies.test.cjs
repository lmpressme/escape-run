'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const built=path.join(__dirname,'../client/index.html'),release=fs.existsSync(built);
const src=fs.readFileSync(release?built:path.join(__dirname,'start.html'),'utf8');
const controller=src.slice(src.indexOf('const townFlights='),src.indexOf('// Outer edges in the coordinates'));
const bodies=release?['clubClearLine','clubVisible','clubAim','clubBodies'].map(name=>
 src.match(new RegExp('^function '+name+'\\([\\s\\S]*?^\\}','m'))[0]).join('\n'):fs.readFileSync(path.join(__dirname,'bodies.js'),'utf8');
const realWalls=JSON.parse(src.split('\n').find(x=>x.startsWith(' walls=[{')).split('=')[1].split('.concat(')[0]);
function world(boxes=[],x=9,z=3,y=0){
 const walls=structuredClone(boxes);
 const player={x,z,yaw:0,pitch:0},motion={dx:0,dz:0,flat:0,townFloor:y,low:0};
 const viewer={position:{x,y:y+1.64,z}};
 const make=new Function('walls','viewer','player','motion','start',`
 const ARENA_X=42,ARENA_Z=40,myId='H';
 let yOff=start,grounded=true,velY=0;
 ${controller}
 ${bodies}
 walls.push(...townStairWalls());townFurniture();
 return {walls,player,viewer,motion,get h(){return yOff},get grounded(){return grounded},clubAim,clubVisible,clubBodies,
   verify(){const q=townCollide(player.x,player.z,.43,motion.townFloor,yOff);return Math.hypot(q.x-player.x,q.z-player.z)}};
 `);
 return make(walls,viewer,player,motion,y);
}
const peer=(x,z,h=0,seat='G1')=>({x,z,h,seat,rest:false});
const still=()=>({x:0,z:0});
const box={x:9,z:2.25,hw:1.5,hd:.02,level:0,height:4.65};
test('Club | aim prioritises the front actor and observes distance, height and viewing angle',()=>{
 const w=world(),target=peer(9,1.5);
 assert.equal(w.clubAim([peer(10,2.2),peer(9,4),target],2),'G1');
 assert.equal(w.clubAim([peer(9,4),peer(8,3),peer(9,1.2,5),peer(9,-1)],2),null);
 assert.equal(w.clubAim([peer(9.4,1.7,0,'G2'),target],2),'G1');
 w.player.pitch=1.3;assert.equal(w.clubAim([target],2),null);
 w.player.pitch=0;w.player.yaw=-Math.PI/2;assert.equal(w.clubAim([peer(10.3,3)],2),'G1');
});
test('Club | line of sight uses the displayed camera, while contact also requires a clear physical path',()=>{
 const w=world([box]);
 assert.equal(w.clubVisible(9,1.68,1.5),false);
 assert.equal(w.clubAim([peer(9,1.5)],2),null);
 w.viewer.position.z=1.9;assert.equal(w.clubVisible(9,1.68,1.5),true);
 assert.equal(w.clubAim([peer(9,1.5)],2),null);
 assert.equal(world([{...box,height:.65}]).clubVisible(9,1.68,1.5),true);
 assert.equal(world([{...box,level:1}]).clubVisible(9,1.68,1.5),true);
 assert.equal(world([{...box,level:-1}]).clubVisible(9,1.68,1.5),true);
 assert.equal(world().clubVisible(10,6.7,1.5),false);
 assert.equal(world([],20,3).clubVisible(20,6.7,1.5),true);
});
test('Club | separation, coincident players, different floors, lifts, seated and drop states',()=>{
 for(const p of [peer(9,2.6),peer(9,3)]){
   const w=world();for(let i=0;i<8;i++)w.clubBodies(1/60,[p],still(),false);
   assert.ok(Math.hypot(p.x-w.player.x,p.z-w.player.z)>.82);
 }
 const w=world();w.clubBodies(.05,[peer(9,3,5)],still(),false);assert.equal(w.player.x,9);
 for(const status of ['immobile','drop','ledge']){
   const w=world(),f={x:4,z:5};w.motion[status]=true;
   w.clubBodies(.05,[peer(9,3)],f,status==='immobile');
   assert.deepEqual(f,still());assert.equal(w.player.x,9);assert.equal(w.player.z,3);
 }
 const sprint=world([],9,3.24),hit={x:0,z:-12};
 sprint.motion.dz=-.585;
 sprint.clubBodies(.05,[peer(9,3)],hit,false);
 assert.ok(sprint.player.z>=3.824);assert.deepEqual(hit,still());
 const blocked=world([box],9,2.71);
 blocked.clubBodies(.05,[peer(9,2.1)],still(),false);
 assert.equal(blocked.player.z,2.71);
});
test('Club | impulse decay is frame-rate independent and stops on contact with thin walls',()=>{
 for(const hz of [20,30,60,120]){
   const free=world(),blocked=world([box]),f={x:0,z:-8},g={x:0,z:-8};
   for(let i=0;i<hz;i++){
     free.clubBodies(1/hz,[],f,false);blocked.clubBodies(1/hz,[],g,false);
     assert.ok(blocked.player.z>=2.7-1e-7);assert.ok(blocked.verify()<1e-7);
   }
   assert.ok(Math.abs(free.player.z-2)<.002);assert.deepEqual(g,still());
   assert.ok(Math.abs(blocked.player.z-2.7)<1e-7);
 }
});
test('Club | impulses cannot cross actual townhouse walls, either floor or guards at the stairs',()=>{
 let count=0;
 const w=world(realWalls);
 for(const y of [0,5]){
   const game=world(realWalls,9,3,y);
   for(let x=-13;x<14;x+=1.4)for(let z=-11;z<12;z+=1.5){
     const p=game.player;p.x=x;p.z=z;game.motion.townFloor=y;
     if(game.verify()>.0001)continue;
     const f={x:11*Math.sin(count),z:11*Math.cos(count)};
     for(let step=0;step<5;step++){
       const prev={x:p.x,z:p.z};
       game.clubBodies(.05,[],f,false);
       assert.ok(Math.hypot(p.x-prev.x,p.z-prev.z)<.61);
       assert.ok(game.verify()<1e-5,JSON.stringify({x,z,y,p,step}));
       count++;
     }
   }
 }
 assert.ok(count>400);
 assert.equal(w.clubVisible(9,6.63,3),false);
});
