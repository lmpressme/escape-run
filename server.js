'use strict';

const http = require('node:http');
const path = require('node:path');
const express = require('express');
const compression = require('compression');
const { ExpressPeerServer } = require('peer');
const { WebSocket, WebSocketServer } = require('ws');

function createServer() {
  const app = express();
  const server = http.createServer(app);
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('Permissions-Policy', 'camera=(), microphone=(self), geolocation=()');
    res.set('X-Frame-Options', 'SAMEORIGIN');
    next();
  });

  app.get('/health', (_req, res) => res.set('Cache-Control', 'no-store').json({ ok: true }));
  app.use(compression({ level: 4 }));
  app.use(express.static(path.join(__dirname, 'client'), {
    index: 'index.html',
    dotfiles: 'deny',
    setHeaders: res => res.set('Cache-Control', 'public, no-cache')
  }));

  // PeerJS negotiates direct connections. /room carries game messages
  // when the clients choose the relay. Both share the HTTP listener.
  const options = { noServer: true, perMessageDeflate: false, maxPayload: 65536 };
  const signal = new WebSocketServer(options);
  const relay = new WebSocketServer(options);
  const hub = new WebSocketServer(options);
  attachHeadquarters(hub);
  const peer = ExpressPeerServer(server, {
    path: '/',
    concurrent_limit: 300,
    allow_discovery: false,
    corsOptions: { origin: false },
    createWebSocketServer: () => signal
  });
  peer.on('error', err => console.warn('PeerJS:', err.code || err.name));
  app.use('/signal', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  }, peer);
  app.use((_req, res) => res.sendStatus(404));
  app.use((err, _req, res, next) => {
    if (res.headersSent) return next(err);
    res.sendStatus(err.status || 500);
  });

  attachRooms(relay);
  server.on('upgrade', (req, socket, head) => {
    const route = req.url.split('?', 1)[0];
    const target = route === '/signal/peerjs' ? signal : route === '/room' ? relay : route === '/hq' ? hub : null;
    if (req.method !== 'GET' || !target || target.clients.size >= 300) {
      socket.destroy();
      return;
    }
    if (req.headers.origin) {
      const origin = URL.canParse(req.headers.origin) ? new URL(req.headers.origin) : null;
      if (!origin || origin.host !== req.headers.host || !['http:', 'https:'].includes(origin.protocol)) {
        socket.destroy();
        return;
      }
    }
    target.handleUpgrade(req, socket, head, ws => target.emit('connection', ws, req));
  });

  // HTTP server.close() alone does not disconnect upgraded sockets.
  server.shutdown = callback => {
    server.close(callback);
    for (const group of [signal, relay, hub]) {
      for (const ws of group.clients) ws.close(1001, 'server shutdown');
      group.close();
    }
  };
  return server;
}

// Only the browser hosting the match simulates gameplay. The server
// routes packets to individual seats and never stores match history.
function attachRooms(wss) {
  const rooms = new Map();
  const maxRooms = 40;
  const maxGuests = 5;

  function send(ws, packet) {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > 2 * 1024 * 1024) return ws.terminate();
    try {
      ws.send(JSON.stringify(packet));
    } catch {
      ws.terminate();
    }
  }

  function reject(ws, reason) {
    send(ws, ['err', reason]);
    ws.close(1008, reason);
  }

  function detach(ws) {
    const room = ws.room;
    if (!room) return;
    ws.room = null;
    if (room.host === ws) {
      rooms.delete(room.code);
      for (const guest of room.guests.values()) {
        guest.room = null;
        guest.close(1001, 'host left');
      }
      room.guests.clear();
    } else if (room.guests.delete(ws.slot)) {
      send(room.host, ['leave', ws.slot]);
    }
  }

  function register(ws, packet) {
    const [type, code, peerId, seatKey] = packet;
    if (typeof code !== 'string' || !/^\d{4}$/.test(code)) return ws.close(1008);
    if (type === 'host' && packet.length === 2) {
      if (rooms.has(code) || rooms.size >= maxRooms) return reject(ws, 'busy');
      ws.room = { host: ws, guests: new Map(), next: 0, code };
      rooms.set(code, ws.room);
      return send(ws, ['ready']);
    }

    const validId = peerId === null || (typeof peerId === 'string' && peerId.length <= 128);
    const validKey = seatKey == null || (typeof seatKey === 'string' && /^[a-f0-9]{32}$/.test(seatKey));
    if (type !== 'join' || packet.length > 4 || !validId || !validKey) return ws.close(1008);
    const room = rooms.get(code);
    if (!room || room.host.readyState !== WebSocket.OPEN) return reject(ws, 'missing');
    if (room.guests.size >= maxGuests) return reject(ws, 'full');

    // Slots are never reused. A delayed packet cannot reach a later occupant.
    ws.room = room;
    ws.slot = ++room.next;
    room.guests.set(ws.slot, ws);
    send(room.host, ['enter', ws.slot, peerId, seatKey ?? null]);
    send(ws, ['ready']);
  }

  function route(ws, packet) {
    const room = ws.room;
    const host = room.host === ws;
    const [type, slot] = packet;
    if (host && type === 'kick' && packet.length === 2 && Number.isSafeInteger(slot)) {
      const guest = room.guests.get(slot);
      if (guest) {
        detach(guest);
        guest.close(1000, 'left');
      }
      return;
    }

    const payload = packet[host ? 2 : 1];
    if (type !== 'data' || packet.length !== (host ? 3 : 2) ||
        !payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return ws.close(1008);
    }
    if (!host) return send(room.host, ['data', ws.slot, payload]);
    const guest = room.guests.get(slot);
    if (guest) send(guest, ['data', payload]);
  }

  wss.on('connection', ws => {
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => ws.terminate());
    const timer = setTimeout(() => ws.terminate(), 9000);
    ws.on('close', () => {
      clearTimeout(timer);
      detach(ws);
    });

    // The host forwards state for all players and needs a larger budget.
    let since = Date.now(), count = 0, bytes = 0;
    ws.on('message', (buf, binary) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const host = ws.room?.host === ws;
      const now = Date.now();
      if (now - since >= 1000) {
        count = bytes = 0;
        since = now;
      }
      bytes += buf.length;
      if (binary || ++count > (host ? 1800 : 240) || bytes > (host ? 4194304 : 524288)) {
        return ws.close(1008);
      }
      let packet;
      try {
        packet = JSON.parse(buf.toString('utf8'));
      } catch {
        return ws.close(1008);
      }
      if (!Array.isArray(packet)) return ws.close(1008);
      if (ws.room) return route(ws, packet);
      clearTimeout(timer);
      register(ws, packet);
    });
  });

  const beat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) {
        ws.alive = false;
        ws.ping();
      }
    }
  }, 20000);
  beat.unref();
  wss.once('close', () => clearInterval(beat));
}

module.exports = { createServer };

if (require.main === module) {
  const host = process.env.HOST || '0.0.0.0';
  const port = process.env.PORT || '3000';
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) {
    console.error('PORT должен быть целым числом от 0 до 65535.');
    process.exit(1);
  }
  const server = createServer();
  server.on('error', err => {
    console.error('Не удалось запустить сервер:', err.message);
    process.exit(1);
  });
  server.listen(Number(port), host, () => {
    console.log('Побег · Рейс 17 — ' + host + ':' + server.address().port);
  });
  let stopping = false;
  function shutdown() {
    if (stopping) return;
    stopping = true;
    server.shutdown(() => process.exit(0));
    setTimeout(() => process.exit(1), 8000).unref();
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}


// Штаб uses temporary rooms. The player's PIN, private list and profile stay on their device.
function attachHeadquarters(wss) {
  const { randomBytes, createHash } = require('node:crypto');
  const online=new Map(), houses=new Map(), bridges=new Map();
  const hex=bytes=>randomBytes(bytes).toString('hex');
  const valid=s=>typeof s==='string'&&/^[a-f0-9]{12}$/.test(s);
  const clean=(s,n)=>typeof s==='string'?s.replace(/[\x00-\x1f\u202a-\u202e<>]/g,' ').replace(/\s+/g,' ').trim().slice(0,n):'';
  const profile=p=>({id:p.id,name:p.name,level:p.level,look:p.look,seat:p.seat,voice:p.voice});
  const bad=(p,text)=>send(p,{t:'notice',text});
  function send(p,m){
    if(p?.ws.readyState===1&&p.ws.bufferedAmount<300000)p.ws.send(JSON.stringify(m));
  }
  // Each device watches at most one opaque channel, independent of friends and house membership.
  const validChannel=s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
  const sealed=m=>typeof m.iv==='string'&&/^[A-Za-z0-9+/]{16}$/.test(m.iv)
    &&typeof m.data==='string'&&m.data.length>=24&&m.data.length<=64024
    &&m.data.length%4===0&&/^[A-Za-z0-9+/]+={0,2}$/.test(m.data);
  function publish(channel,packet){
    for(const p of online.values())if(p.watch===channel)send(p,packet);
  }
  function sync(p,m){
    if(m.t==='watch'){
      if(m.channel!==''&&!validChannel(m.channel))return;
      p.watch=m.channel;
      const bridge=bridges.get(p.watch);
      send(p,{t:'sync',connected:!!bridge});
      if(bridge?.snapshot)send(p,bridge.snapshot);
      return;
    }
    const bridge=bridges.get(p.watch);
    if(!bridge)return;
    if(m.t==='refresh'&&Date.now()-bridge.refreshedAt>=1000){
      bridge.refreshedAt=Date.now();
      send(bridge,{t:'refresh'});
    }else if(m.t==='mark'&&sealed(m))send(bridge,{t:'mark',iv:m.iv,data:m.data});
  }
  function all(r,m,except){
    for(const p of r.people)if(p!==except)send(p,m);
  }
  function roster(r){
    all(r,{t:'roster',members:[...r.people].map(profile)});
  }
  function enter(p,r){
    r.people.add(p);p.home=r;
    p.seat=['H','G1','G2','G3','G4','G5'].find(k=>![...r.people].some(q=>q!==p&&q.seat===k));
    send(p,{t:'home',code:r.code,owner:r.owner.id,seat:p.seat,board:r.board,pairs:r.pairs});
    roster(r);
  }
  function own(p){
    let code;do{code=hex(4)}while(houses.has(code));
    const r={code,owner:p,people:new Set(),board:p.board,pairs:null};
    houses.set(code,r);enter(p,r);
  }
  function leave(p){
    const r=p.home;if(!r)return;
    r.people.delete(p);p.home=null;
    if(r.owner===p){
      houses.delete(r.code);
      for(const guest of r.people){
        guest.home=null;
        bad(guest,'Хозяин вышел. Ты снова в своём доме.');own(guest);
      }
      r.people.clear();
    }else roster(r);
  }
  function contacts(p){
    const peers=[...p.friends].map(k=>online.get(k)).filter(q=>q?.friends.has(p.id));
    send(p,{t:'online',ids:peers.map(q=>q.id)});
  }
  function notify(p){contacts(p);for(const id of p.friends)if(online.has(id))contacts(online.get(id))}
  const readBoard=tasks=>{
    if(!Array.isArray(tasks))return [];
    const known=new Set(),out=[];
    for(const q of tasks.slice(0,56)){
      if(!q||typeof q.id!=='string'||!/^[0-9a-f]{20}$/.test(q.id)||known.has(q.id)||!valid(q.author)||!clean(q.title,160))continue;
      known.add(q.id);
      out.push({id:q.id,title:clean(q.title,160),author:q.author,by:clean(q.by,16),crew:Array.isArray(q.crew)?[...new Set(q.crew.filter(valid))].slice(0,6):[],done:q.done===true});
    }
    return out;
  };
  function work(p,a){
    const r=p.home,b=r.board,task=b.find(x=>x.id===a.id);
    if(a.op==='create'){
      if(b.length>=56)return bad(p,'На доске уже 56 задач. Убери выполненные.');
      const title=clean(a.title,160);if(!title)return;
      const assignee=[...r.people].find(q=>q.id===a.assignee);
      b.unshift({title,id:hex(10),author:p.id,by:p.name,crew:assignee?[assignee.id]:[],done:false});
    }else if(a.op==='clear'&&p===r.owner){
      for(let i=b.length-1;i>=0;i--)if(b[i].done)b.splice(i,1);
    }else if(task&&!task.done){
      const ix=task.crew.indexOf(p.id),canEdit=p===r.owner||task.author===p.id;
      if(a.op==='take'&&ix<0&&task.crew.length<6)task.crew.push(p.id);
      else if(a.op==='release'&&ix>=0)task.crew.splice(ix,1);
      else if(a.op==='delete'&&canEdit)b.splice(b.indexOf(task),1);
      else if(a.op==='assign'&&canEdit&&(a.assignee===''||[...r.people].some(q=>q.id===a.assignee)))task.crew=a.assignee?[a.assignee]:[];
      else if(a.op==='done'&&(ix>=0||!task.crew.length)){
        if(ix<0)task.crew.push(p.id);
        task.done=true;
        for(const member of r.people)if(task.crew.includes(member.id))send(member,{t:'award',id:task.id});
      }else return bad(p,'Состав задачи изменился. Сначала присоединись к ней.');
    }else return;
    all(r,{t:'board',board:b});
  }
  function receive(p,m){
    const r=p.home;
    if(m.t==='watch'||m.t==='refresh'||m.t==='mark')return sync(p,m);
    if(m.t==='pose'){
      const f=(v,lo,hi)=>Number.isFinite(v)?Math.min(hi,Math.max(lo,v)):0;
      all(r,{t:'pose',seat:p.seat,x:f(m.x,-45,45),z:f(m.z,-45,45),h:f(m.h,0,9),yaw:f(m.yaw,-7,7),
        activity:['work','rest','board'].includes(m.activity)?m.activity:'',left:Math.round(f(m.left,0,7200))},p);return;
    }
    if(m.t==='audio'){
      const q=[...r.people].find(v=>v.seat===m.to);
      if(q&&q!==p&&(q===r.owner||p===r.owner)&&['voiceRoster','voiceBox','voiceKey'].includes(m.msg?.t)
        &&(m.msg.t!=='voiceRoster'||p===r.owner))send(q,{t:'audio',from:p.seat,msg:m.msg});
      return;
    }
    if(m.t==='look'){p.look=Math.min(4,Math.max(0,m.look|0));p.level=Math.max(1,Math.min(9999,m.level|0));roster(r);return}
    if(m.t==='task'){work(p,m);return}
    if(m.t==='pairs'){
      const next=hqDeal(r.pairs,m.action||{},p.name);
      if(next!==r.pairs&&next){r.pairs=next;all(r,{t:'pairs',pairs:next})}
      return;
    }
    if(m.t==='return'&&r.owner!==p){leave(p);own(p);return}
    if(m.t==='join'){
      const target=houses.get(m.code);
      if(!target)return bad(p,'Дом не найден. Проверь код и связь с хозяином.');
      if(target===r)return bad(p,'Ты уже в этом доме.');
      if(target.people.size>=6)return bad(p,'В доме уже шесть человек.');
      if(p===r.owner&&r.people.size>1)return bad(p,'Сначала дождись выхода гостей из твоего дома.');
      leave(p);enter(p,target);return;
    }
    if(!valid(m.id)||m.id===p.id)return;
    const other=online.get(m.id);
    if(m.t==='remove'){
      p.pending.delete(m.id);p.friends.delete(m.id);contacts(p);
      if(other){other.pending.delete(p.id);other.friends.delete(p.id);send(other,{t:'remove',id:p.id});contacts(other)}
      return;
    }
    if(!other)return bad(p,'Друг должен быть в «Штабе» и в сети. Проверь его ID.');
    if(m.t==='ask'&&Date.now()-(p.asked.get(m.id)||0)>5000){
      p.asked.set(m.id,Date.now());other.pending.add(p.id);
      send(other,{t:'ask',who:profile(p)});bad(p,'Запрос отправлен.');
    }else if(m.t==='accept'&&p.pending.has(m.id)){
      if(p.friends.size>=64||other.friends.size>=64)return bad(p,'Достигнут предел в 64 друга.');
      p.pending.delete(m.id);other.pending.delete(p.id);p.friends.add(m.id);other.friends.add(p.id);
      send(p,{t:'friend',who:profile(other)});send(other,{t:'friend',who:profile(p)});notify(p);
    }else if(m.t==='invite'&&p.friends.has(m.id)&&other.friends.has(p.id)&&p===r.owner){
      send(other,{t:'invite',who:profile(p),code:r.code});bad(p,'Приглашение отправлено.');
    }
  }
  wss.on('connection',ws=>{
    let user=null,bridge=null,since=Date.now(),count=0,size=0;
    ws.alive=true;ws.on('pong',()=>ws.alive=true);
    const timer=setTimeout(()=>ws.terminate(),15000);
    ws.on('error',()=>ws.terminate());
    ws.on('close',()=>{
      clearTimeout(timer);
      if(bridge&&bridges.get(bridge.channel)===bridge){
        bridges.delete(bridge.channel);
        bridge.snapshot=null;
        publish(bridge.channel,{t:'sync',connected:false});
      }
      if(user&&online.get(user.id)===user){online.delete(user.id);leave(user);notify(user)}
    });
    ws.on('message',(buf,binary)=>{
      if(ws.readyState!==1)return;
      if(Date.now()-since>=1000){since=Date.now();count=size=0}
      if(binary||++count>(user&&user.home?.owner===user?1000:600)||(size+=buf.length)>2400000)return ws.close(1008);
      try{
        const m=JSON.parse(buf.toString());
        if(!m||typeof m.t!=='string')return;
        if(user){receive(user,m);return}
        if(bridge){
          if(m.t==='snapshot'&&sealed(m)){
            bridge.snapshot={t:'snapshot',iv:m.iv,data:m.data};
            publish(bridge.channel,bridge.snapshot);
          }
          return;
        }
        if(m.t==='bridge'){
          if(!validChannel(m.channel)||bridges.has(m.channel))return ws.close(1008);
          clearTimeout(timer);
          bridge={ws,channel:m.channel,snapshot:null,refreshedAt:0};
          bridges.set(m.channel,bridge);
          publish(m.channel,{t:'sync',connected:true});
          return;
        }
        if(m.t!=='hi'||typeof m.key!=='string'||!/^[a-f0-9]{64}$/.test(m.key)||!clean(m.name,16))return ws.close(1008);
        const id=createHash('sha256').update(m.key).digest('hex').slice(0,12);
        if(online.has(id)){ws.send(JSON.stringify({t:'duplicate'}));ws.close(1008);return}
        clearTimeout(timer);
        user={id,ws,level:Math.min(9999,Math.max(1,m.level|0)),look:Math.min(4,Math.max(0,m.look|0)),name:clean(m.name,16),
          voice:m.voice===2?2:1,board:readBoard(m.board),asked:new Map(),pending:new Set(),
          friends:new Set(Array.isArray(m.friends)?m.friends.filter(valid).slice(0,64):[])};
        online.set(id,user);own(user);notify(user);
      }catch{ws.close(1008)}
    });
  });
  const timer=setInterval(()=>{for(const ws of wss.clients){
    if(!ws.alive)ws.terminate();else if(ws.readyState===1){ws.alive=false;ws.ping()}
  }},25000);
  timer.unref();wss.on('close',()=>clearInterval(timer));
}

// Shared cabinet "Пары". Only the room host deals cards and accepts picks.
// Names and all times are supplied by the host. No player clocks are compared.
function hqDeal(prev, action, name, now=Date.now()){
  if(!action || (action.type!=='new' && action.type!=='pick')) return prev;
  if(action.round!=null && action.round!==(prev?.round||0)) return prev;
  const fresh=action.type==='new', i=action.index;
  if(fresh ? prev&&!prev.done : prev?.done||!Number.isInteger(i)||i<0||i>11) return prev;
  let s=prev;
  if(!s||fresh){
    const round=(prev?.round||0)+1;
    // Seed the shuffle from the round and creation time to allow replay in tests.
    let seed=(now ^ Math.imul(round,0x9e3779b1))>>>0;
    const deck=[0,0,1,1,2,2,3,3,4,4,5,5];
    for(let n=11;n>0;n--){
      seed=(Math.imul(seed,1664525)+1013904223)>>>0;
      const j=Math.floor((n+1)*seed/4294967296);
      [deck[n],deck[j]]=[deck[j],deck[n]];
    }
    s={round,deck,seq:0,found:0,score:0,moves:0,matched:0,chain:0,open:[],lock:0,done:false};
    if(fresh)return s;
  }
  if((s.matched & (1<<i)) || now<s.lock) return prev;
  const by=String(name||'Игрок').slice(0,24),seq=s.seq+1;
  if(s.open.length!==1)return {...s,seq,by,open:[i],lock:0};
  const first=s.open[0];
  if(first===i)return prev;
  const moves=s.moves+1;
  if(s.deck[first]!==s.deck[i])return {...s,seq,by,moves,open:[first,i],chain:0,lock:now+870};
  const found=s.found+1,chain=s.chain+1,gain=100+(chain-1)*25;
  return {...s,seq,by,moves,open:[],matched:s.matched|(1<<first)|(1<<i),found,chain,gain,
          score:s.score+gain,done:found===6};
}
