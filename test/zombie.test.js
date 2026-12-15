'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const html=readFileSync(join(__dirname,'../client/index.html'),'utf8');
function part(a,b){
  const i=html.indexOf(a),j=html.indexOf(b,i);
  assert.ok(i>=0&&j>i,'Missing '+a);
  return html.slice(i,j);
}
const line=name=>part('const '+name+'=', '\n');
const THREE={};
const three=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(m=>m[1].slice(0,140).includes('Three.js Authors'));
vm.runInNewContext(three[1],{exports:THREE,module:{exports:THREE}});
// Run the actual HQ timer, rigs, navigation and hit detection, without
// a renderer, network, clock, audio samples or access to real tasks.
const walls=html.match(/function buildTown\(\)\{\s*walls=(\[.*?\])\.concat\(townStairWalls\(\)\);/)[1];
const source=new vm.Script([
  line('ARENA_X'),line('JUMP_V'),part('const townFlights=','const townRails='),
  'walls.push(...townStairWalls());townFurniture();',
  part('function clubClearLine(','function clubBodies('),
  line('frameTown'),part('const mine=()=>[...(p.daily','\n'),line('statusNow'),part('const hiding=()=>','\n'),
  line('contestant'),line('fighting'),
  part('const horde=(()=>{','function marks(peers)'),
  '({delayTick,horde,townCollide,townSafePoint})'
].join('\n'));
function setup(x=11.965,z=2,h=0){
  const hud={dataset:{},style:{},hidden:true},sounds=[];
  const state={THREE,walls:JSON.parse(walls),root:new THREE.Group(),selectedMap:'town',
    p:{id:'me',mine:[{id:'one',done:false}],zombieMinutes:1},board:[],manual:'',active:true,
    seat:'H',document:{hidden:false},page:'',prefs:{},seated:null,carried:false,townLift:{},
    run:null,duel:null,challenge:null,tableState:{},isTouch:false,$:id=>id==='whyHorde'?hud:null,
    force:{x:0,z:0},ouch:0,sceneFoley:{cue:key=>sounds.push(key)}};
  const api=source.runInNewContext(state);
  const spawn=api.townSafePoint(x,z,h);
  Object.assign(state,{player:{x:spawn.x,z:spawn.z,yaw:0},yOff:spawn.height,motion:{townFloor:spawn.height},
    viewer:{position:{x:spawn.x,y:spawn.height+1.64,z:spawn.z}}});
  let now=1000;
  const draw=ms=>api.delayTick(Math.min(.05,ms/1000),now+=ms);
  function advance(ms){
    while(ms>0){const d=Math.min(ms,500);draw(d);ms-=d}
  }
  function start(){draw(0);advance(60000);assert.equal(api.horde.wave,1);assert.equal(api.horde.count,1)}
  function quiet(){
    assert.equal(api.horde.wave,0);assert.equal(api.horde.count,0);assert.equal(api.horde.pressure,0);
    assert.equal(state.root.children.length,0);assert.equal(hud.hidden,true);
  }
  return {...api,state,hud,sounds,advance,draw,start,quiet};
}

test('Zombies | only local unfinished work counts, with a 20-second warning and a real off switch',()=>{
  const {state:s,advance,draw,quiet,horde,hud}=setup();
  s.p.mine[0].done=true;s.board=[{id:'a',crew:['friend']},{id:'b',crew:[]}];
  draw(0);advance(120000);quiet();
  s.board[0].crew.push('me');advance(1000);
  advance(39000);quiet();
  advance(1000);assert.ok(!hud.hidden);assert.match(hud.innerHTML,/20 с/);
  advance(19999);assert.equal(horde.wave,0);
  advance(1);assert.equal(horde.wave,1);assert.match(hud.innerHTML,/Волна 1/);
  s.p.zombieMinutes=0;draw(50);advance(120000);quiet();
  s.p.zombieMinutes=1;draw(50);advance(30000);quiet();
  s.p.id='friend';draw(50);advance(30000);quiet();
});

test('Zombies | finishing a task or a step grants a fresh interval even with other work pending',()=>{
  const {state:s,start,advance,quiet,horde}=setup();
  const second={id:'two',steps:[{done:false}]};
  s.p.mine.push(second);start();
  s.p.mine[0].done=true;advance(1000);quiet();
  advance(30000);quiet();advance(30000);assert.equal(horde.wave,1);
  second.steps[0].done=true;advance(1000);quiet();
  advance(30000);quiet();advance(30000);assert.equal(horde.wave,1);
  s.p.daily={rows:[{id:'two',done:true}]};
  advance(120000);quiet();
});

test('Zombies | busy, manual focus and a running focus clock all dismiss attackers immediately',()=>{
  for(const mode of ['busy','focus','clock','desk']){
    const {state:s,start,draw,advance,quiet}=setup();
    start();
    if(mode==='clock'){s.manual='free';s.p.clock={end:9999999}}
    else if(mode==='desk')s.page='mine';
    else s.manual=mode;
    draw(50);quiet();advance(62000);quiet();
    s.manual=s.page='';s.p.clock=null;
    draw(50);advance(35000);quiet();
  }
});

test('Zombies | hidden tabs, games and paused controls cannot consume the remaining time',()=>{
  const {state:s,draw,advance,quiet,horde}=setup();
  draw(0);advance(30000);
  s.document.hidden=true;advance(60000);s.document.hidden=false;quiet();
  s.run={players:['H'],phase:'seek'};advance(60000);s.run=null;quiet();
  s.duel={from:'H',to:'G1'};advance(60000);s.duel=null;quiet();
  s.tableState.chess={phase:'play',players:[{seat:'H'}]};advance(60000);s.tableState={};quiet();
  s.prefs.open=true;advance(60000);s.prefs.open=false;quiet();
  draw(3600000);advance(9000);quiet();
  advance(21000);assert.equal(horde.wave,1);
});

test('Zombies | 2, 3 and 4 attackers approach, land hits, recoil and release Three.js resources',()=>{
  const {state:s,start,draw,horde,sounds,townCollide,quiet}=setup(26,29);
  start();
  assert.equal(horde.hit(true),false,'out of reach');
  const first=s.root.children[0],batch=first.children.find(m=>m.isInstancedMesh);
  let disposed=0;
  batch.geometry.addEventListener('dispose',()=>disposed++);
  const task=JSON.stringify(s.p),matrix=batch.instanceMatrix.array.slice();
  function frames(n){
    for(let i=0;i<n;i++){
      draw(50);
      for(const g of s.root.children){
        const {x,y,z}=g.position,b=townCollide(x,z,.36,y,y);
        assert.ok(Math.hypot(b.x-x,b.z-z)<.001,'capsule inside an obstacle');
      }
    }
  }
  for(const wave of [1,2,3]){
    frames(130);
    assert.equal(horde.wave,wave);assert.equal(horde.count,wave+1);
    assert.ok(s.ouch&&Math.hypot(s.force.x,s.force.z)>0&&horde.pressure>0);
    if(wave===1){
      assert.notDeepEqual(batch.instanceMatrix.array,matrix);
      assert.ok(batch.instanceMatrix.array.every(Number.isFinite));
    }
    for(let remaining=wave+1;remaining;remaining--){
      const target=s.root.children[0].position;
      s.player.yaw=Math.atan2(s.player.x-target.x,s.player.z-target.z);
      if(wave===1&&remaining===2){
        assert.ok(horde.hit(false));assert.equal(horde.count,2);
        frames(22);assert.ok(horde.hit(false));
      }else assert.ok(horde.hit(true));
      assert.equal(horde.count,remaining-1);frames(16);
    }
    assert.equal(s.root.children.length,0);
    if(wave<3)frames(106);
  }
  assert.equal(disposed,1);assert.ok(sounds.includes('clubImpact'));
  assert.equal(JSON.stringify(s.p),task);
  frames(200);assert.equal(horde.count,0);
  s.manual='busy';draw(50);quiet();
});
