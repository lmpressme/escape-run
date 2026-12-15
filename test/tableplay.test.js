// Exercise the shipped Three.js projections and card texture indices without a
// browser or GPU. The ambient canvas and production batching are not required.
'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const vm=require('node:vm');
const html=readFileSync(join(__dirname,'../client/index.html'),'utf8');
const library=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(x=>x[1]).find(s=>s.slice(0,140).includes('Three.js Authors'));
const T={};
vm.runInNewContext(library,{exports:T,module:{exports:T}});
function source(name,indent=''){
  const start=html.indexOf('function '+name+'('),end=html.indexOf('\n'+indent+'}',start);
  assert.ok(start>0&&end>start,'Missing '+name);
  return html.slice(start,end+indent.length+2);
}
function scene(){
  const noop=()=>{};
  const art={
    PI:Math.PI,
    group(parent,x=0,y=0,z=0,yaw=0){
      const g=new T.Group();g.position.set(x,y,z);g.rotation.y=yaw;parent.add(g);return g;
    },
    mesh(parent,geo,x,y,z,w,h,d,color,rx,ry,rz,material){
      const m=new T.Mesh(geo,material);
      m.position.set(x,y,z);m.scale.set(w,h,d);m.rotation.set(rx,ry,rz);parent.add(m);
    },
    canvas(w,h,draw){draw(new Proxy({},{get:()=>noop}));return new T.Texture()},
    oval:noop,box:noop,cyl:noop,batch:noop
  };
  const api=vm.createContext({THREE:T,Art:art,performance,hqPairArt:Array.from({length:6},()=>['x'])});
  vm.runInContext([source('whyTables'),source('whyChairs'),source('whyPieces'),source('tableCamera',' ')].join('\n'),api);
  return api;
}
const names=['durak','poker','chess','game'];
function game(api,world,variant,me,players,data={},pairState=null){
  const t=api.whyTables(world)[0],seats=api.whyChairs(world),root=new T.Group();
  const pieces=api.whyPieces(root,[t],seats);
  const gameNo=names.indexOf(variant)+1;
  const playing=Object.fromEntries(Object.keys(players).map(s=>[s,gameNo]));
  pieces.update({[variant]:data},pairState,me,players,playing);
  root.updateMatrixWorld(true);
  return {pieces,root,t,seats};
}
function project(api,t,seat,page,width,height,yaw=0){
  const camera=new T.PerspectiveCamera(83,width/height,.05,300);
  Object.assign(api,{atTable:t,player:seat,yOff:seat.y,camera,page,innerWidth:width,innerHeight:height});
  api.tableCamera(yaw);camera.updateMatrixWorld(true);
  return camera;
}

// Only the rasterizer is mocked. Picking is done by the shipped raycaster in
// the actual hand scene, using a camera rotated and translated at the table.
function paintFan(pieces,camera,settings){
  let overlay;
  const order=[];
  const renderer={
    clearDepth(){order.push('depth')},
    render(fan,cam){
      assert.equal(cam,camera);
      assert.ok(fan.isScene);
      order.push('draw');overlay=fan;
    }
  };
  pieces.paintHand(renderer,camera,settings);
  assert.deepEqual(order,['depth','draw']);
  const cards=[];
  overlay.traverseVisible(m=>{if(m.userData.index!=null)cards.push(m)});
  const point=(card,x=0,y=0)=>card.localToWorld(new T.Vector3(x,y,0)).project(camera);
  const hit=p=>pieces.hitCard(p.x,p.y,camera);
  return {overlay,cards,point,hit};
}
const privateCards=['AS','7C','8D','9S','10H','2D','JC','KD','QC','QS','4D','3S','9H'];
test('3D hand | pick visible cards and reject clipped corners and stale pages at all six seats',()=>{
  const api=scene();
  const {t,seats,pieces}=game(api,'town','durak','H',{H:'patio0'});
  const hand=privateCards;
  for(const [width,height,count] of [[1366,768,10],[375,812,6],[844,390,10],[320,568,6],[760,1024,8],[568,320,8],[1024,1366,10]]){
    const ceiling=height*.78;
    for(const [j,seat] of seats.entries()){
      const camera=project(api,t,seat,'durak',width,height,j%2?.63:-.48);
      if(width<height){camera.fov=95;camera.updateProjectionMatrix()}
      const cfg={hand,start:0,count,hover:-1,raised:-1,width,height,ceiling,dt:.08};
      const {cards,point,hit}=paintFan(pieces,camera,cfg);
      assert.equal(cards.length,count);
      for(const [i,mesh] of cards.entries()){
        assert.equal(mesh.userData.index,i);
        // In the narrow layout the next card can cover part of the face.
        // Its printed left corner must stay inside the playable viewport.
        const p=point(mesh,-42/130,65/182); // rank is at (-42,-65) in a 130×182 atlas slot
        assert.ok(Math.abs(p.x)<1&&p.y<1&&height*(1-p.y)/2<ceiling);
        assert.equal(hit(p),i,'wrong rank at '+width+'×'+height+' for '+seat.id+' card '+i);
      }
      assert.equal(hit({x:0,y:.99}),-1);
      assert.equal(hit(point(cards[0],-.495,.495)),-1);
      assert.equal(hit(point(cards.at(-1),.495,.495)),-1);
      const old=point(cards[0],-.31,.31);
      const next=paintFan(pieces,camera,{...cfg,start:hand.length-1});
      assert.equal(next.cards.length,1);
      assert.equal(next.hit(old),-1);
      assert.equal(next.hit(next.point(next.cards[0])),hand.length-1);
    }
  }
  pieces.dispose();
});
test('3D hand | nearest printed face wins an overlap and hover lifts the selected card',()=>{
  const api=scene();
  const {t,seats,pieces}=game(api,'maze','durak','H',{H:'patio4'});
  const width=375,height=812,ceiling=594;
  const camera=project(api,t,seats[4],'durak',width,height,.34);
  const cfg={hand:privateCards,start:6,count:6,hover:-1,raised:-1,width,height,ceiling,dt:.08};
  const {cards,hit,point}=paintFan(pieces,camera,cfg);
  const a=cards[2],b=cards[3],center=point(a);
  const between=center.clone().lerp(point(b),.5);
  const ray=new T.Raycaster();
  ray.setFromCamera(between,camera);
  assert.equal(new Set(ray.intersectObjects([a,b],false).map(h=>h.object)).size,2);
  assert.equal(hit(between),9);
  for(const state of [{hover:8},{raised:8}]){
    const frame=paintFan(pieces,camera,{...cfg,...state});
    assert.ok(frame.point(a).y>center.y);
    assert.equal(frame.hit(between),8);
    assert.equal(frame.hit(frame.point(b,0,-.24)),9);
  }
  pieces.dispose();
});
for(const type of ['durak','poker']){
  test('3D hand | '+type+' never duplicates private faces in the world and frees its resources',()=>{
    const api=scene(),hand=['AS','KD'],seatMap={H:'patio1',G1:'patio4',G2:'patio5'};
    const d={phase:'play',players:Object.keys(seatMap).map(seat=>({seat,count:2})),hand,board:[],pairs:[],stock:0};
    const state={[type]:d},playing={H:names.indexOf(type)+1};
    const {t,seats,pieces,root}=game(api,'dust',type,'H',seatMap,d);
    const world=()=>atlasFaces(root).filter(f=>f.value!=='back').map(f=>f.value);
    assert.deepEqual(world(),hand);
    const camera=project(api,t,seats[1],type,1280,720);
    assert.equal(pieces.hitCard(0,0,camera),-1);
    // Same table and revision: focus alone must invalidate the static batch.
    pieces.update(state,null,'H',seatMap,playing,0);
    root.updateMatrixWorld(true);
    assert.deepEqual(world(),[]);
    const held=atlasFaces(root).filter(q=>q.pos.z-t.z>.4);
    assert.equal(held.length,8);
    assert.ok(held.every(f=>f.value==='back'));
    const {overlay,cards,point,hit}=paintFan(pieces,camera,{
      hand,start:0,count:10,hover:-1,raised:-1,width:1280,height:720,ceiling:540,dt:.08,playable:[1]
    });
    assert.ok(!root.getObjectById(overlay.id));
    assert.deepEqual(atlasFaces(overlay).map(f=>f.value),['AS','AS','KD','KD']);
    assert.equal(hit(point(cards[1])),1);
    const p=point(cards[0]);
    const resources=new Set();
    overlay.traverse(m=>{
      if(m.isMesh)for(const o of [m.material,m.geometry,m.material.map])resources.add(o);
    });
    const events=[];
    for(const obj of resources)obj.addEventListener('dispose',()=>events.push(obj));
    pieces.update(state,null,'H',seatMap,playing);
    assert.deepEqual(world(),hand);
    assert.equal(events.length,0);
    pieces.dispose();pieces.dispose();
    assert.equal(events.length,resources.size);
    assert.equal(new Set(events).size,resources.size);
    assert.equal(root.children.length,0);
    assert.equal(overlay.children.length,0);
    assert.equal(hit(p),-1);
  });
}
function atlasFaces(root){
  const faces=[];
  root.traverse(m=>{
    if(!m.isMesh)return;
    const uv=m.geometry.getAttribute('uv');
    const col=Math.floor(4*(uv.getX(0)+uv.getX(3))),row=Math.floor(8-4*(uv.getY(0)+uv.getY(3)));
    const tile=col+8*row-1;
    const value=tile<0?'back':(['2','3','4','5','6','7','8','9','10','J','Q','K','A'][tile%13]+'SHDC'[Math.floor(tile/13)]);
    const pos=new T.Vector3().setFromMatrixPosition(m.matrixWorld);
    faces.push({value,pos});
  });
  return faces;
}
for(const type of ['durak','poker']){
  test(type+' shows identical public faces, opposite backs and only the receiving hand',()=>{
    const api=scene(),hands={H:['6C','7D'],G1:['KS','QH']},players={H:'patio1',G1:'patio4'};
    const publicFaces=type==='poker'?['8C','9S','10H']:['8C','9C'];
    for(const me of ['H','G1','G2']){
      const state={phase:'play',players:Object.keys(players).map(seat=>({seat,count:2})),
        hand:hands[me]||[],board:publicFaces,pairs:[publicFaces],stock:0};
      const {root,t,pieces,seats}=game(api,'town',type,me,players,state);
      const cards=atlasFaces(root);
      assert.deepEqual(cards.filter(q=>q.value!=='back').map(q=>q.value).sort(),publicFaces.concat(state.hand).sort());
      for(const p of Object.keys(players)){
        const sign=p==='H'?-1:1;
        const held=cards.filter(q=>sign*(q.pos.z-t.z)>.4);
        assert.equal(held.length,4);
        assert.equal(held.filter(q=>q.value==='back').length,p===me?2:4);
      }
      const open=cards.filter(q=>publicFaces.includes(q.value));
      assert.ok(open.every(q=>Math.abs(q.pos.x-t.x)<.6&&Math.abs(q.pos.z-t.z)<.32&&q.pos.y>t.y));
      if(players[me]){
        const self=seats.find(s=>s.id===players[me]);
        const other=seats.find(s=>s.id===players[me==='H'?'G1':'H']);
        for(const [w,h] of [[1366,768],[375,812],[844,390]]){
          const camera=project(api,t,self,type,w,h);
          // Leave 42% of the viewport below public cards for the controls.
          const centers=open.map(q=>q.pos.clone().project(camera));
          assert.ok(centers.every(q=>Math.abs(q.x)<.92&&q.y>-.16&&q.y<.6));
          const face=new T.Vector3(other.x,other.y+1.03,other.z).project(camera);
          assert.ok(Math.abs(face.x)<.92&&face.y>.1&&face.y<.75);
        }
      }
      pieces.dispose();assert.equal(root.children.length,0);
    }
  });
}
test('six viewpoints, four maps, portrait and landscape: board centres and all squares are clickable',()=>{
  const api=scene(),ray=new T.Raycaster();
  for(const world of ['town','dust','maze','market'])for(const kind of ['chess','game']){
    const chess=kind==='chess';
    const {t,seats,pieces}=game(api,world,kind,'H',{H:'patio4'},{players:[{seat:'H',color:'w'}],board:{}});
    for(const seat of seats)for(const [w,h] of [[1366,768],[375,812],[844,390]]){
      const camera=project(api,t,seat,kind,w,h);
      const center=new T.Vector3(t.x,t.y+.033,t.z).project(camera);
      assert.ok(Math.abs(center.x)<.001&&Math.abs(center.y)<.32);
      for(let i=0;i<(chess?64:12);i++){
        const file=i%(chess?8:4),row=Math.floor(i/(chess?8:4));
        const x=chess?(file-3.5)*.12:(file-1.5)*.235,z=chess?(row-3.5)*.12:(row-1)*.235;
        const point=new T.Vector3(t.x+x,t.y+.033,t.z+z).project(camera);
        assert.ok(Math.abs(point.x)<.97&&point.y<.84&&point.y>-.55);
        ray.setFromCamera(point,camera);
        assert.equal(pieces.pick(0,chess?2:3,ray.ray),chess?'abcdefgh'[file]+(8-row):i);
      }
    }
    pieces.dispose();
  }
});

test('3D hand | a trump of equal rank asks the defender whether to beat or transfer',()=>{
  const render=vm.runInNewContext('('+source('clubTables')+')');
  const choices=[],caption={},box={hidden:true,dataset:{},querySelector:()=>caption};
  const root={contains:()=>true,isConnected:true};
  const host={querySelector:s=>s==='.ct-root'?root:s==='.ct-choice'?box:null};
  const table={hand:['6D','7D','6H'],players:[{name:'A',seat:'H'},{name:'B',seat:'G1'}],
    phase:'play',variant:'transfer',trump:'8D',stock:24,discard:0,actor:'H',owner:'H',
    defender:'H',defendIndex:0,pairs:[['6S',null]],actions:[],legal:[0,1],transfer:[0,2],transferTo:'G1'};
  render(host,'durak',table,'H',x=>choices.push(JSON.stringify(x)),true);
  assert.ok(!host.innerHTML.includes('data-card='));
  assert.match(host.innerHTML,/data-variant="transfer" aria-pressed="true"/);
  const click=dataset=>root.onclick({target:{closest:()=>({dataset})}});
  host.chooseCard(0);assert.equal(choices.length,0);assert.equal(box.hidden,false);
  assert.match(caption.textContent,/6♦/);
  click({choice:'cancel'});assert.ok(box.hidden);assert.equal(choices.length,0);
  host.chooseCard(0);click({choice:'play'});
  host.chooseCard(0);click({choice:'transfer'});
  host.chooseCard(1);host.chooseCard(2);
  click({variant:'throw'});
  assert.deepEqual(choices.map(s=>JSON.parse(s)),[
    {op:'play',card:0},{op:'transfer',card:0},{op:'play',card:1},{op:'transfer',card:2},
    {op:'variant',variant:'throw'}
  ]);
  render(host,'durak',{...table,nextVariant:'throw'},'G1',()=>{},true);
  assert.doesNotMatch(host.innerHTML,/data-variant=/);
  assert.match(host.innerHTML,/Следующий заход · Подкидной/);
});
