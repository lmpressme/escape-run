'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs'),{join}=require('node:path');
const html=readFileSync(join(__dirname,'../client/index.html'),'utf8');
const server=readFileSync(join(__dirname,'../server.js'),'utf8');
const walls=JSON.parse(html.match(/function buildTown\(\)\{\s*walls=(\[.*?\])\.concat\(townStairWalls\(\)\);/)[1]);
const part=(src,a,b)=>src.slice(src.indexOf(a),src.indexOf(b,src.indexOf(a)));
const get=name=>part(html,'function '+name+'(','\n}')+'\n}';
const env=new Function('walls',`
const ARENA_X=42,ARENA_Z=40;
${part(html,'const townFlights=','const townRails=')}
${part(html,'const JUMP_V=',';')};
${get('clubClearLine')}
${get('clubSeats')}
walls.push(...townStairWalls());townFurniture();
return {JUMP_V,GRAV,clubClearLine,townGround,townCollide,townSupport,slots:clubSeats(walls),fittings:townFittings()};
`)(walls);
const seatOnServer=new Function(part(server,'function townFittings()','function clubPlacement(')+'\nreturn clubLocation;')();
const {townCollide,townSupport,townGround,clubClearLine,JUMP_V,GRAV}=env;
const clear=(x,z,h,y=h)=>{
  const q=townCollide(x,z,.43,h,y);
  return Math.hypot(x-q.x,z-q.z)<.0001;
};
function approach(b){
  const {x,z,seat,level}=b,h=5*level;
  for(let n=0;n<32;n++)for(let d=.61;d<1.8;d+=.08){
    const yaw=n*Math.PI/16,ox=x+d*Math.sin(yaw),oz=z+d*Math.cos(yaw);
    if(!clear(ox,oz,h)||townGround(ox,oz,h)!==h||townSupport(ox,oz,h,h)!==h)continue;
    if(seat&&!clubClearLine(ox,h+1.54,oz,x,h+1.37,z))continue;
    // Horizontal motion across the edge during an ordinary jump.
    let pass=true;
    for(let j=0;j<=20;j++){
      const t=.19+.018*j,s=j/20;
      if(!clear(ox+(x-ox)*s,oz+(z-oz)*s,h,h+t*JUMP_V-.5*GRAV*t*t)){pass=false;break}
    }
    if(pass)return true;
  }
  return false;
}
test('Townhouse | 13 toilet lids support jumps and match the network seating slots',()=>{
  let counts=[0,0];
  for(const [id,b] of env.fittings){
    if(!b.seat)continue;
    const s=env.slots.find(q=>q.id==='wc'+id),h=b.level*5;
    counts[b.level]++;
    assert.deepEqual(seatOnServer(s.id),s);
    assert.equal(s.y,h+.55);
    assert.equal(townSupport(s.x,s.z,h,h+1),s.y);
    assert.ok(clear(s.x,s.z,h,s.y),'lid '+id);
    assert.ok(approach(b),'approach '+id);
    const mouth=walls.find(w=>w.id===id);
    assert.ok((s.x-mouth.x)*-Math.sin(s.yaw)+(s.z-mouth.z)*-Math.cos(s.yaw)>.07,'faces away from flush plate');
  }
  assert.deepEqual(counts,[6,7]);assert.equal(seatOnServer('wc0'),null);
});
test('Townhouse | 8 tubs have a raised rim and lower dry basin accessible by jumping',()=>{
  let counts=[0,0];
  for(const [id,b] of env.fittings){
    if(b.seat)continue;
    counts[b.level]++;
    const {x,z,hw,hd,level}=b,h=level*5;
    assert.ok(approach(b),'tub approach '+id);
    assert.ok(clear(x,z,h,h+.125),'inside '+id);
    assert.equal(townSupport(x,z,h,h+1),h+.125);
    for(const sign of [-1,1]){
      assert.equal(townSupport(x+sign*(hw-.05),z,h,h+1),h+.75);
      assert.equal(townSupport(x,z+sign*(hd-.05),h,h+1),h+.75);
    }
  }
  assert.deepEqual(counts,[2,6]);
});
test('Townhouse | walk into east WC under the return flight, keep the landing above',()=>{
  const b=env.fittings.get(1586);
  let q={x:2.24,z:-6.5};
  for(let i=0;i<36;i++)q=townCollide(q.x,q.z+.04,.43,0,0);
  assert.ok(Math.abs(q.z-b.z)<.03);
  assert.equal(townGround(b.x,b.z,0),0);
  assert.equal(townGround(b.x,b.z,5),3.4125);
  assert.ok(clubClearLine(q.x,1.54,q.z,b.x,1.37,b.z));
});
test('Townhouse | both stair pictures are entirely above their adjacent handrails',()=>{
  const frame=html.match(/\[-2\.064,-2\.927,0,5,([.\d]+),([.\d]+)\],\[1\.348,-2\.65,R,4,([.\d]+),([.\d]+)\]/);
  assert.ok(frame);
  for(const [w,y,step] of [[frame[1],frame[2],1.5875],[frame[3],frame[4],3.4125]]){
    const below=Number(y)-(w*.56+.15)/2;
    assert.ok(below>step+1.08);
  }
});
