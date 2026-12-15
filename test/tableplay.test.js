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
    canvas(w,h,draw){draw(new Proxy({},{get:()=>noop}));return {dispose:noop}},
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
function project(api,t,seat,page,width,height){
  const camera=new T.PerspectiveCamera(83,width/height,.05,300);
  Object.assign(api,{atTable:t,player:seat,yOff:seat.y,camera,page,innerWidth:width,innerHeight:height});
  api.tableCamera();camera.updateMatrixWorld(true);
  return camera;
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
