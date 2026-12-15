'use strict';

const http = require('node:http');
const path = require('node:path');
const express = require('express');
const compression = require('compression');
const { ExpressPeerServer } = require('peer');
const { WebSocket, WebSocketServer } = require('ws');

const RELEASE = Object.freeze({
  web: '18.7',
  version: '18.7.0',
  download: 'https://github.com/lmpressme/escape-run/releases/latest',
  notes: 'Приложение теперь обновляется само: кнопка «Обновить», без скачивания вручную.',
  // The 18.7+ Mac app replaces itself from this release asset after checking its size and SHA-256.
  mac: Object.freeze({
    zip: 'https://github.com/lmpressme/escape-run/releases/download/v18.7.0/Why-Not-Mac.zip',
    size: 119440511,
    sha256: '07b751624c4699ccefaa174b15207b138311b43bda11516d7196420a654e9ea5'
  })
});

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
  // The current release. The Mac app reads it to offer its own download, and
  // open game pages compare `web` with their build to offer a reload.
  app.get('/desktop.json', (_req, res) => res.set('Cache-Control', 'no-store').json(RELEASE));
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
    console.log('Why Not? — ' + host + ':' + server.address().port);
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
  function wear(p,m){
    const style=Number.isInteger(m.style)&&m.style>=0&&m.style<=4?m.style:0;
    p.style=p.level>=[1,1,1,2,3][style]?style:0;
    p.tone=Number.isInteger(m.tone)&&m.tone>=0&&m.tone<=5?m.tone:0;
  }
  const profile=p=>({id:p.id,name:p.name,level:p.level,look:p.look,seat:p.seat,voice:p.voice,...(p.club?{style:p.style,tone:p.tone}:{})});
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
    all(r,{t:'roster',members:[...r.people].map(q=>q.outside?{...profile(q),outside:true}:profile(q))});
  }

// Authoritative HQ placement. World metres, floor height 0 or 5, yaw a
// clockwise index in the same four-direction basis as the client. Regenerate
// the three arrays together when editing buildTown / hqFurnish / clubSeats.

function whyTables(world){
 const here={town:[0,24.36],dust:[4.15,5.2],market:[5,15.7],maze:[7,.65]};
 if(!Object.hasOwn(here,world))return [];
 const [x,z]=here[world];
 const out=[{id:'garden',x,y:.85,z,hw:1.52,hd:.64,ids:Array.from({length:6},(_,j)=>'patio'+j)}];
 if(world==='town'){
   // Original seat numbers must stay in lockstep with clubSeats and clubPlan.
   function old(id,x,y,z,hw,hd,start,n){
     out.push({id,x,y,z,hw,hd,old:true,ids:Array.from({length:n},(_,j)=>'s'+(start+j))});
   }
   old('terrace',13.2142,.624,14.3673,.555,.94,34,4);
   old('salon',-8.9687,.624,9.3784,1.208,.696,20,8);
   old('diningA',-1.9473,.75,8.2771,.837,1.302,28,3);
   old('diningB',3.9094,.75,8.2772,.837,1.302,31,3);
   old('libraryA',-10.77,.571,.756,.528,1.055,53,3);
   old('libraryB',10.14,.571,7.86,1.055,.528,56,3);
 }
 return out;
}
function whyChairs(world){
 const t=whyTables(world)[0];
 return t?t.ids.map((id,i)=>({
   id,table:t.id,kind:'seat',x:t.x+(i%3)-1,y:.55,z:t.z+(i<3?-1.08:1.08),yaw:i<3?Math.PI:0
 })):[];
}


function townFittings(){
 // Rhino ID, floor, centre of lid or basin, then WC yaw in quarter turns
 // or tub half-width / half-depth. Keep these separate from s0…s58 to
 // preserve saved and networked furniture IDs in both wings.
 const fittings=new Map();
 for(const [id,level,x,z,turn] of [
   [430,0,-.318,-8.446,0],[478,0,-.461,-5.054,2],[658,0,2.732,2.852,2],
   [881,0,-12.105,-5.210,2],[1080,0,6.203,-8.208,-1],[1586,0,2.965,-5.045,1],
   [1166,1,-5.358,-6.910,1],[1248,1,12.623,2.869,0],[1319,1,-6.891,8.445,-1],
   [1397,1,2.412,5.205,0],[2165,1,-12.522,2.558,0],[2223,1,-12.522,-3.814,2],
   [2689,1,4.563,-5.966,0]
 ]){
   const side=Math.abs(turn)===1;
   fittings.set(id,{x,z,level,hw:side?.371:.284,hd:side?.284:.371,
     seat:{id:'wc'+id,kind:'seat',x,z,y:5*level+.55,yaw:turn*Math.PI/2}});
 }
 for(const [id,level,x,z,hw,hd] of [
   [880,0,-13.351,-4.503,.588,1.240],[1614,0,6.986,-11.051,1.318,.582],
   [1165,1,-7.623,-7.680,.582,1.318],[1247,1,12.722,.729,1.318,.582],
   [1318,1,-6.106,11.125,1.318,.582],[1396,1,2.678,2.899,1.349,.582],
   [2164,1,-12.621,.108,1.318,.582],[2222,1,-12.621,-1.364,1.318,.582]
 ])fittings.set(id,{x,z,level,hw,hd});
 return fittings;
}

const clubPlan = (() => {
  const fittings=townFittings(),lids=new Map();
  for(const {seat} of fittings.values())if(seat)lids.set(seat.id,seat);
  // Axis-aligned collision shapes [x,z,halfWidth,halfDepth,floorIndex].
  // -1 applies to both floors. Includes the exact seat and bed support pads.
  const solid = [
    ...Array.from(fittings.values(),b=>[b.x,b.z,b.hw,b.hd,b.level]),
    [-4.2468,-11.8262,0.622,0.1938,0],
    [-0.5666,-11.8262,1.5083,0.1938,0],
    [-14.132,-10.7024,0.1938,1.3175,0],
    [-14.132,-5.9361,0.1938,2.2087,0],
    [-14.132,1.0982,0.1938,3.5856,0],
    [-14.132,6.4069,0.1938,0.4831,0],
    [-4.676,-10.4118,0.1947,1.2205,0],
    [-8.3197,-10.5086,0.1938,1.5113,0],
    [-7.7675,-9.1911,0.3585,0.1938,0],
    [-5.1905,-9.1911,0.3585,0.1938,0],
    [-13.7444,-11.8262,0.1938,0.1938,0],
    [-8.707,-11.8262,0.1936,0.1938,0],
    [-3.8666,-7.8349,0.6167,0.0775,0],
    [-1.5406,-7.8349,0.1593,0.0775,0],
    [-0.1423,-7.8349,1.084,0.0775,0],
    [-2.9323,-5.6649,1.551,0.0775,0],
    [-0.1423,-5.6649,1.084,0.0775,0],
    [-1.3038,-10.9096,0.0775,0.7228,0],
    [-1.3038,-8.1181,0.0775,0.8287,0],
    [-1.3038,-5.3237,0.0775,0.7257,0],
    [-1.3038,-3.3105,0.0775,0.0474,0],
    [-8.3582,-7.0111,0.155,1.9863,0],
    [-8.3582,-3.3689,0.155,0.1058,0],
    [-11.0707,-3.1081,2.8675,0.155,0],
    [-4.6383,-7.8036,0.155,0.3413,0],
    [-4.6383,-5.4402,0.155,0.6271,0],
    [-1.3058,-3.1081,2.2475,0.155,0],
    [-4.6382,4.5082,0.155,0.1756,0],
    [-4.6382,6.2132,0.155,0.2894,0],
    [-4.3019,4.4876,0.1813,0.155,0],
    [-0.892,4.4876,1.8337,0.155,0],
    [-4.251,11.8887,0.2322,0.1938,0],
    [0.7865,11.8887,0.1553,0.1938,0],
    [-4.677,8.8663,0.1938,1.9762,0],
    [1.9298,-9.1912,0.6006,0.1938,0],
    [4.6811,-9.1912,0.6006,0.1938,0],
    [5.4755,-10.7024,0.1938,1.3175,0],
    [9.428,-11.8263,3.7588,0.1938,0],
    [14.233,-11.245,0.1938,0.3875,0],
    [14.233,-5.6262,0.1938,0.5813,0],
    [3.8475,-5.2774,0.041,0.155,0],
    [6.185,-5.2774,0.9041,0.155,0],
    [9.2703,-5.2774,0.6311,0.155,0],
    [11.2612,-5.2774,0.1198,0.155,0],
    [11.3352,-3.9696,0.1938,1.4628,0],
    [11.3352,-0.2496,0.1938,0.3972,0],
    [12.7841,-5.2387,1.2552,0.1938,0],
    [11.5828,-0.0462,0.0539,0.1938,0],
    [6.0722,2.7054,0.155,0.3878,0],
    [2.8325,4.6425,1.5033,0.155,0],
    [6.0565,4.6425,0.1707,0.155,0],
    [5.5142,-6.7887,0.155,1.3562,0],
    [2.4917,2.1626,1.1625,0.155,0],
    [5.0957,2.1626,1.1315,0.155,0],
    [9.3354,-0.0075,0.566,0.155,0],
    [-2.9255,-10.9375,1.4338,0.5813,0],
    [0.1919,-10.8826,0.6336,0.6335,0],
    [0.6102,-9.1991,0.2463,0.3488,0],
    [-0.3176,-8.3619,0.1937,0.3643,0],
    [0.5317,-6.1687,0.3326,0.31,0],
    [0.5349,-7.3386,0.3294,0.31,0],
    [-0.4606,-5.1379,0.1938,0.3643,0],
    [-2.9308,-5.2154,1.4332,0.2868,0],
    [0.5703,-4.4249,0.2867,1.0463,0],
    [-13.8129,0.5631,0.041,0.601,0],
    [-13.6015,0.7604,0.217,1.8303,0],
    [-1.7543,5.2829,0.6204,0.5241,0],
    [3.4779,5.4378,0.6204,0.5241,0],
    [2.7321,2.7672,0.1938,0.3643,0],
    [4.9407,2.6575,0.8603,0.2547,0],
    [1.7012,3.3251,0.2868,1.0463,0],
    [3.8092,2.5717,0.155,0.5641,0],
    [3.8092,4.4317,0.155,0.0558,0],
    [7.425,11.5878,0.2783,0.041,0],
    [7.425,11.3617,0.9543,0.217,0],
    [-13.6089,6.6963,0.3294,0.1938,0],
    [-5.0064,6.6963,0.5231,0.1938,0],
    [1.5726,11.8887,0.2434,0.1938,0],
    [7.1939,11.8887,1.5028,0.1938,0],
    [13.7951,11.8887,0.2442,0.1938,0],
    [-12.3882,-9.3387,1.4338,1.2788,0],
    [-12.1557,-5.821,1.7825,0.078,0],
    [-13.3661,-4.5033,0.487,1.124,0],
    [-12.1054,-5.2942,0.1939,0.3643,0],
    [-10.4506,-5.3029,0.0775,0.4411,0],
    [-10.4506,-3.365,0.0775,0.1019,0],
    [-11.9717,-3.5951,0.3488,0.2463,0],
    [-8.6203,-9.1916,0.041,0.601,0],
    [-8.8464,-9.1916,0.217,1.8303,0],
    [11.4031,-10.0825,1.2787,1.4338,0],
    [6.2255,-7.3699,0.5563,0.0775,0],
    [8.318,-7.3699,0.1412,0.0775,0],
    [1.936,-3.8847,0.5216,0.5061,0],
    [6.0007,-9.4343,0.2463,0.3488,0],
    [6.1187,-8.2079,0.3642,0.1938,0],
    [8.3817,-9.54,0.0775,2.0925,0],
    [9.2343,-11.8262,3.9525,0.1938,1],
    [8.9478,-5.2387,0.9536,0.1938,1],
    [12.784,-5.2387,1.6427,0.1938,1],
    [14.233,-11.245,0.1938,0.3875,1],
    [14.233,-5.82,0.1938,0.3875,1],
    [9.3555,-10.0825,1.2787,1.4338,1],
    [-4.5802,-11.8262,0.2906,0.1938,1],
    [0.8448,-11.8262,0.4844,0.1938,1],
    [-7.1036,-3.1091,0.3227,0.1559,1],
    [-5.0121,-3.1091,0.2189,0.1559,1],
    [-1.7708,-3.1091,2.7125,0.1559,1],
    [8.188,-5.0062,0.1938,0.041,1],
    [8.188,-0.085,0.1938,0.2325,1],
    [-10.8375,-0.6281,3.1007,0.155,1],
    [-13.9382,-11.8262,0.3875,0.1938,1],
    [-8.5133,-11.8262,0.3874,0.1938,1],
    [-4.677,-11.5635,0.1938,0.0689,1],
    [-4.677,-9.7422,0.1938,0.3574,1],
    [-0.6083,-9.3382,1.4337,1.2788,1],
    [4.8805,-1.5558,1.2322,1.1997,1],
    [11.4042,-0.0462,3.0225,0.1938,1],
    [-12.388,-8.219,1.4337,1.2788,1],
    [-0.8408,-6.1315,1.7825,0.0775,1],
    [-7.6377,-7.6798,0.4806,1.2013,1],
    [-5.2737,-6.9098,0.3643,0.1939,1],
    [-2.5457,-5.589,0.0775,0.465,1],
    [-6.0362,-8.6258,1.0495,0.287,1],
    [-12.3882,7.543,1.4337,1.2788,1],
    [-8.6204,-8.0872,0.041,0.601,1],
    [-8.8465,-8.0872,0.217,0.9733,1],
    [-7.8423,7.5745,0.041,0.601,1],
    [-8.0683,7.5746,0.217,1.8303,1],
    [2.8793,9.457,1.4337,1.2788,1],
    [12.5286,7.596,1.4337,1.2788,1],
    [7.8871,8.9764,0.041,0.601,1],
    [7.661,8.9764,0.217,1.8303,1],
    [12.7217,0.7133,1.2012,0.4805,1],
    [12.623,2.9531,0.1937,0.3643,1],
    [13.7077,2.1712,0.2463,0.3488,1],
    [12.6678,3.4801,1.3714,0.0775,1],
    [8.4114,7.6394,0.041,0.601,1],
    [8.6375,7.6394,0.217,1.8303,1],
    [11.2189,0.7611,0.0775,0.6136,1],
    [11.2189,3.6286,0.0775,0.8589,1],
    [14.233,2.6101,0.1938,2.4625,1],
    [14.233,8.2676,0.1938,1.955,1],
    [-7.583,8.1688,0.155,3.5262,1],
    [-4.7155,9.0989,0.0775,1.7435,1],
    [-6.1065,11.1403,1.2014,0.4805,1],
    [-6.9756,8.4451,0.3642,0.1938,1],
    [-7.0965,9.7977,0.2463,0.3488,1],
    [-6.8456,7.2779,0.5824,0.0775,1],
    [-4.7531,7.2779,0.1151,0.0775,1],
    [-0.6083,9.6732,1.4337,1.2787,1],
    [-4.5276,9.1561,0.041,0.601,1],
    [-4.3015,9.026,0.217,1.7002,1],
    [-14.132,-10.5086,0.1938,1.1238,1],
    [-14.132,-5.9361,0.1938,2.2087,1],
    [-14.132,1.0982,0.1938,3.5856,1],
    [-14.132,8.0732,0.1938,2.1494,1],
    [-5.8784,11.8888,1.8596,0.1938,1],
    [1.0299,11.8888,0.3987,0.1938,1],
    [6.2723,11.8888,0.1938,0.1938,1],
    [7.8502,11.8888,0.1441,0.1938,1],
    [-7.0681,4.4876,0.6699,0.155,1],
    [-1.9533,4.4876,2.895,0.155,1],
    [-4.6383,-6.6339,0.155,1.5109,1],
    [-8.3583,-7.0602,0.1551,1.9372,1],
    [3.8522,2.1626,2.523,0.155,1],
    [8.1147,2.1626,0.1895,0.155,1],
    [2.6777,2.8833,1.2323,0.4805,1],
    [2.4125,5.2896,0.1937,0.3643,1],
    [1.6608,4.3412,0.2463,0.3488,1],
    [3.6349,5.8051,2.4994,0.0775,1],
    [4.0417,2.8955,0.0775,0.5779,1],
    [4.0417,5.298,0.0775,0.4296,1],
    [6.0567,5.3401,0.0775,0.3875,1],
    [6.0567,2.705,0.0775,0.3875,1],
    [-4.3761,-8.9326,0.041,0.601,1],
    [8.1492,6.0763,0.155,3.7587,1],
    [8.7896,4.4101,0.4854,0.0775,1],
    [-7.4918,-5.278,0.7115,0.155,1],
    [-5.0893,-5.278,0.296,0.155,1],
    [3.7782,-3.1074,2.449,0.155,0],
    [3.6541,-4.4249,0.155,1.1625,0],
    [2.8792,-8.2435,1.4337,0.6588,0],
    [1.4127,-5.6649,0.0835,0.0775,0],
    [3.196,-5.6649,0.4599,0.0775,0],
    [1.6608,-5.045,0.363,0.465,0],
    [3.0497,-5.0451,0.3643,0.1939,0],
    [6.9861,-11.0661,1.2012,0.4811,0],
    [4.7082,-0.0075,1.519,0.155,0],
    [-6.6921,-9.1911,1.8213,0.1938,1],
    [4.7082,-3.1074,1.519,0.155,1],
    [4.7082,-0.0075,1.519,0.155,1],
    [5.5142,-8.0794,0.155,0.0655,1],
    [5.5142,-5.9482,0.155,0.5157,1],
    [-8.3197,-11.5688,0.1938,0.0637,1],
    [-8.3197,-9.7475,0.1938,0.3626,1],
    [4.8805,-1.5558,1.2322,1.1997,0],
    [6.0722,6.9558,0.155,2.1582,0],
    [6.0722,11.4662,0.155,0.2287,0],
    [-4.6382,4.6632,0.0775,0.041,1],
    [-2.4373,2.3168,1.519,0.155,0],
    [-2.4373,-0.9381,1.519,0.155,0],
    [-2.6095,0.6767,1.2322,1.1997,0],
    [8.1492,0.2228,0.155,0.0753,1],
    [8.1492,1.9279,0.155,0.0797,1],
    [3.4991,-9.1913,2.1699,0.1938,1],
    [5.4754,-11.5635,0.1939,0.069,1],
    [5.4754,-9.7423,0.1939,0.3573,1],
    [14.2212,10.292,0.0697,0.992,0],
    [12.989,11.8963,1.054,0.041,0],
    [-11.2257,-11.8068,2.325,0.0581,0],
    [14.2136,-8.5325,0.0581,2.325,0],
    [-2.8498,-11.8455,0.775,0.0581,0],
    [-1.6938,11.9081,2.325,0.0581,0],
    [3.7536,11.9081,1.9375,0.0581,0],
    [3.3055,-9.2105,0.775,0.0581,0],
    [-11.2257,-11.8455,2.325,0.0581,1],
    [-1.9645,-11.8455,2.325,0.0581,1],
    [14.2523,-8.5325,0.0581,2.325,1],
    [3.7536,11.9082,2.325,0.0581,1],
    [-1.6938,11.9082,2.325,0.0581,1],
    [1.1355,-8.3774,0.1938,3.255,1],
    [1.1355,5.1364,0.1938,0.8001,1],
    [1.1355,9.8039,0.1938,2.0849,1],
    [-14.132,-8.7648,0.1938,0.62,0],
    [-14.132,-3.1074,0.1938,0.62,0],
    [-14.132,5.3038,0.1938,0.62,0],
    [-14.132,11.4625,0.1938,0.62,0],
    [-4.677,-8.7648,0.1938,0.62,0],
    [5.4755,-8.7649,0.1938,0.62,0],
    [13.8067,-11.8263,0.62,0.1938,0],
    [1.1355,-0.393,0.1938,4.7294,0],
    [10.5214,-5.2387,0.62,0.1938,0],
    [10.5214,-0.0462,0.62,0.1938,0],
    [-4.1733,-3.1081,0.62,0.155,0],
    [-4.677,5.3038,0.1938,0.62,0],
    [-4.677,11.4625,0.1938,0.62,0],
    [14.233,11.4625,0.1938,0.62,0],
    [8.3965,10.0288,0.4023,0.1938,1],
    [13.744,10.0288,0.2952,0.1938,1],
    [-13.6476,10.0288,0.2906,0.1938,1],
    [-8.2225,10.0288,0.4845,0.1938,1],
    [-7.5819,-3.8945,0.1561,1.2285,1],
    [-7.5819,-0.6228,0.1561,0.4932,1],
    [-7.5819,2.8765,0.1561,1.4561,1],
    [-12.6207,0.0927,1.2013,0.4805,1],
    [-12.522,2.6424,0.1938,0.3643,1],
    [-12.3106,3.1694,1.6276,0.0775,1],
    [-10.6055,0.1404,0.0775,0.6135,1],
    [-10.6055,3.1629,0.0775,1.0139,1],
    [3.8241,-5.2774,2.4948,0.155,1],
    [7.9316,-5.2774,0.0627,0.155,1],
    [-13.5662,1.4644,0.2868,1.5113,1],
    [-8.203,4.0993,0.4651,0.0775,1],
    [-4.15,-8.9326,0.217,0.9733,1],
    [-12.6207,-1.3488,1.2012,0.4805,1],
    [-12.522,-3.8985,0.1938,0.3643,1],
    [-12.3106,-4.4255,1.6276,0.0775,1],
    [-10.6055,-4.419,0.0775,1.0139,1],
    [-10.6055,-1.3966,0.0775,0.6135,1],
    [-13.5662,-2.7205,0.2868,1.5113,1],
    [8.188,11.1525,0.1938,0.93,1],
    [7.0861,11.8887,0.62,0.1938,0],
    [-11.3913,9.2411,0.4224,1.4002,0],
    [-9.7827,11.4924,0.434,0.4219,0],
    [-6.6718,9.2411,0.4224,1.4002,0],
    [-8.9687,9.3784,1.1031,0.5914,0],
    [-8.2404,11.4924,0.434,0.4219,0],
    [-1.9473,8.2771,0.7362,1.2013,0],
    [-2.887,9.1352,0.2062,0.1746,0],
    [-2.887,8.3358,0.2062,0.1746,0],
    [-2.887,7.5267,0.2062,0.1746,0],
    [3.9094,8.2772,0.7362,1.2013,0],
    [4.8491,7.4191,0.2062,0.1746,0],
    [4.8491,8.2186,0.2062,0.1746,0],
    [4.8491,9.0276,0.2062,0.1746,0],
    [14.233,5.6926,0.1938,0.62,0],
    [-2.4373,2.3168,1.519,0.155,1],
    [-2.4373,-0.9381,1.519,0.155,1],
    [-2.6095,0.6767,1.2322,1.1997,1],
    [-4.677,11.4625,0.1938,0.62,1],
    [3.6664,-8.6261,1.4991,0.2872,1],
    [4.563,-5.882,0.1939,0.3643,1],
    [13.0042,-8.1852,0.5037,0.5038,1],
    [-14.1707,8.8663,0.155,1.9762,0],
    [-11.7258,6.727,1.5577,0.062,0],
    [-6.3318,6.727,0.7983,0.062,0],
    [14.2136,2.4938,0.0581,2.5788,0],
    [12.9542,-0.0656,1.3175,0.0581,0],
    [-14.132,-8.7648,0.1938,0.62,1],
    [-14.132,-3.1074,0.1938,0.62,1],
    [-14.132,5.3038,0.1938,0.62,1],
    [-4.677,-8.7648,0.1938,0.62,1],
    [5.4755,-8.7649,0.1938,0.62,1],
    [13.8067,-11.8263,0.62,0.1938,1],
    [1.1355,-0.393,0.1938,4.7294,1],
    [10.5214,-5.2387,0.62,0.1938,1],
    [10.5214,-0.0462,0.62,0.1938,1],
    [-4.1733,-3.1081,0.62,0.155,1],
    [-4.677,5.3038,0.1938,0.62,1],
    [-4.677,11.4625,0.1938,0.62,1],
    [7.0861,11.8887,0.62,0.1938,1],
    [14.233,5.6926,0.1938,0.62,1],
    [1.1355,-8.5712,0.1938,3.4488,0],
    [1.1355,7.0197,0.1938,2.6833,0],
    [1.1355,11.846,0.1938,0.2365,0],
    [1.1355,-17.0112,0.1938,4.9912,0],
    [0.0542,-11.9737,14.3607,0.041,1],
    [-14.2755,0,0.0465,12.0125,1],
    [14.3763,0.0388,0.0543,12.0513,1],
    [0.062,12.0513,14.3685,0.0542,1],
    [11.315,-2.5885,0.155,2.4955,1],
    [11.0825,-5.2467,3.1775,0.1627,1],
    [8.188,-1.1571,0.039,0.7621,1],
    [12.6092,10.0288,0.7621,0.039,1],
    [-12.5174,9.9513,0.7621,0.039,1],
    [-6.5,-11.79,1.64,0.039,1],
    [3.31,-11.79,1.99,0.039,1],
    [-10.925,11.86,3.215,0.039,1],
    [-14.06,11.135,0.28,0.925,1],
    [-7.795,11.135,0.065,0.925,1],
    [8.445,11.135,0.065,0.925,1],
    [12.08,-4.48,0.348,0.348,0],
    [-5.9,8,0.36,0.36,0],
    [-8.49,0.756,0.65,2.06,0],
    [-10.77,0.756,0.525,1.05,0],
    [10.14,5.19,2.06,0.65,0],
    [10.14,7.86,1.05,0.525,0],
    [-11.51,-2.704,1.21,0.229,0],
    [6.493,7.361,0.229,1.21,0],
    [-13.303,3.929,0.359,0.359,0],
    [13.506,10.461,0.359,0.359,0],
    [3.782,2.015,2.449,0.028,-1],
    [1.333,-1.55,0.028,3.565,-1],
    [2.263,-5.115,0.93,0.028,1],
    [4.712,-5.115,1.519,0.028,1],
    [4.712,0.155,1.519,0.028,-1],
    [3.193,-1.55,0.028,1.705,-1],
    [4.712,-3.255,1.519,0.028,-1],
    [6.231,1.085,0.028,0.93,1],
    [2.263,-3.255,0.93,0.028,0],
    [-1.5035,-2.9605,2.449,0.028,-1],
    [0.9455,0.68975,0.028,3.65025,-1],
    [0.0155,4.34,0.93,0.028,-1],
    [-2.4335,4.34,1.519,0.028,1],
    [-2.4335,-1.1005,1.519,0.028,-1],
    [-0.9145,0.68975,0.028,1.79025,-1],
    [-2.4335,2.48,1.519,0.028,-1],
    [-3.9525,-2.0305,0.028,0.93,1],
    [-0.9145,3.41,0.028,0.93,0],
    [10.03,0.467,1.18,0.225,0],
    [-13.345,5.29,0.493,0.492,0],
    [-13.889,5.29,0.05,0.955,0],
    [-2.9255,-10.9375,1.5238,0.6713,0],
    [-12.3882,-9.3387,1.5238,1.3688,0],
    [11.4031,-10.0825,1.3687,1.5238,0],
    [9.3555,-10.0825,1.3687,1.5238,1],
    [-0.6083,-9.3382,1.5237,1.3688,1],
    [-12.388,-8.219,1.5237,1.3688,1],
    [-12.3882,7.543,1.5237,1.3688,1],
    [2.8793,9.457,1.5237,1.3688,1],
    [12.5286,7.596,1.5237,1.3688,1],
    [-0.6083,9.6732,1.5237,1.3687,1],
    [2.8792,-8.2435,1.5237,0.7488,0],
    [-11.3913,9.2411,0.5294,1.5072,0],
    [-11.8437,9.2411,0.077,1.5072,0],
    [-11.3913,7.8129,0.5294,0.079,0],
    [-11.3913,10.6693,0.5294,0.079,0],
    [-9.7827,11.4924,0.532,0.532,0],
    [-9.7827,11.9494,0.532,0.075,0],
    [-10.2357,11.4924,0.079,0.532,0],
    [-9.3297,11.4924,0.079,0.532,0],
    [-6.6718,9.2411,0.5294,1.5072,0],
    [-6.2194,9.2411,0.077,1.5072,0],
    [-6.6718,7.8129,0.5294,0.079,0],
    [-6.6718,10.6693,0.5294,0.079,0],
    [-8.9687,9.3784,1.2081,0.6964,0],
    [-8.2404,11.4924,0.532,0.532,0],
    [-8.2404,11.9494,0.532,0.075,0],
    [-8.6934,11.4924,0.079,0.532,0],
    [-7.7874,11.4924,0.079,0.532,0],
    [-1.9473,8.2771,0.8372,1.3023,0],
    [-2.887,9.1352,0.318,0.285,0],
    [-3.1675,9.1352,0.0375,0.285,0],
    [-2.887,8.3358,0.318,0.285,0],
    [-3.1675,8.3358,0.0375,0.285,0],
    [-2.887,7.5267,0.318,0.285,0],
    [-3.1675,7.5267,0.0375,0.285,0],
    [3.9094,8.2772,0.8372,1.3023,0],
    [4.8491,7.4191,0.318,0.285,0],
    [5.1296,7.4191,0.0375,0.285,0],
    [4.8491,8.2186,0.318,0.285,0],
    [5.1296,8.2186,0.0375,0.285,0],
    [4.8491,9.0276,0.318,0.285,0],
    [5.1296,9.0276,0.0375,0.285,0],
    [13.0042,-8.1852,0.6047,0.6048,1],
    [-8.49,0.756,0.638,2.05,0],
    [-8.074,0.756,0.222,2.05,0],
    [-8.49,-1.215,0.638,0.079,0],
    [-8.49,2.727,0.638,0.079,0],
    [-10.77,0.756,0.525,1.05,0],
    [10.14,5.19,2.05,0.638,0],
    [10.14,4.774,2.05,0.222,0],
    [8.169,5.19,0.079,0.638,0],
    [12.111,5.19,0.079,0.638,0],
    [10.14,7.86,1.05,0.525,0]
  ];
  // Stairs, doorways, shared stations, respawns and the path to the arcade.
  const clear = [
    [3.79,-1.55,2.55,3.66,-1],
    [-1.22,0.69,2.82,3.71,-1],
    [-4.62,0.677,0.82,0.82,-1],
    [6.95,-1.556,0.82,0.82,-1],
    [-4.53,-2.04,0.82,0.82,-1],
    [-4.53,3.41,0.82,0.82,-1],
    [6.82,1.09,0.82,0.82,-1],
    [6.82,-4.18,0.82,0.82,-1],
    [10.03,3.79,0.56,0.56,0],
    [9,3.69,0.56,0.56,0],
    [11.07,3.69,0.56,0.56,0],
    [12.18,3.78,0.56,0.56,0],
    [8,3.78,0.56,0.56,0],
    [13.36,3.78,0.56,0.56,0],
    [10.03,2.36,0.51,0.51,0],
    [-11.39,5.29,0.51,0.51,0],
    [7.43,7.16,0.45,3.82,0],
    [1.815,10.53,6.065,0.45,0],
    [-3.8,8.07,0.45,2.91,0],
    [-3.65,5.61,0.6,0.45,0],
    [-3.5,4.665,0.45,1.395,0],
    [-7.445,3.75,4.395,0.48,0],
    [-11.39,4.535,0.45,1.205,0],
    [-6.479,-9.1911,0.51,0.83,0],
    [-2.4749,-7.8349,0.51,0.83,0],
    [-2.2381,-7.8349,0.51,0.83,0],
    [-1.3038,-9.5668,0.83,0.51,0],
    [-1.3038,-6.6694,0.83,0.51,0],
    [-1.3038,-3.97795,0.83,0.51,0],
    [-8.3582,-4.24975,0.83,0.51,0],
    [-4.6383,-6.7648,0.83,0.51,0],
    [-3.42315,4.4876,0.51,0.83,0],
    [4.5847,-5.2774,0.51,0.83,0],
    [7.86415,-5.2774,0.51,0.83,0],
    [11.3352,-1.5768,0.83,0.51,0],
    [5.1108,4.6425,0.51,0.83,0],
    [3.8092,3.75585,0.83,0.51,0],
    [-10.4506,-4.16435,0.83,0.51,0],
    [7.4793,-7.3699,0.51,0.83,0],
    [-6.00595,-3.1091,0.51,0.83,1],
    [-4.677,-10.7971,0.83,0.51,1],
    [11.2189,2.0722,0.83,0.51,1],
    [-5.5657,7.2779,0.51,0.83,1],
    [-5.62325,4.4876,0.51,0.83,1],
    [7.1502,2.1626,0.51,0.83,1],
    [4.0417,4.1709,0.83,0.51,1],
    [-6.0828,-5.278,0.51,0.83,1],
    [2.11615,-5.6649,0.51,0.83,0],
    [5.5142,-7.2389,0.83,0.51,1],
    [-8.3197,-10.8076,0.83,0.51,1],
    [6.0722,10.17575,0.83,0.51,0],
    [8.1492,1.07315,0.83,0.51,1],
    [5.4754,-10.79705,0.83,0.51,1],
    [1.1355,6.82775,0.83,0.51,1],
    [-7.5819,-1.891,0.83,0.51,1],
    [-7.5819,0.6454,0.83,0.51,1],
    [-10.6055,1.45145,0.83,0.51,1],
    [7.0939,-5.2774,0.51,0.83,1],
    [-10.6055,-2.7076,0.83,0.51,1],
    [1.1355,10.65625,0.83,0.51,0],
    [-8.645,6.69,0.55,0.86,0],
    [8.149,-3.404,0.86,0.55,1],
    [10.362,9.99,0.55,0.86,1],
    [-10.27,9.99,0.55,0.86,1]
  ];
  // clubSeats() insertion order. Slot sN has [x,y,z,kind].
  const seats = [
    [-2.6855,0.55,-10.9375,"bed"],
    [-12.6282,0.72,-8.7437,"bed"],
    [-12.6282,0.72,-9.9337,"bed"],
    [10.8081,0.72,-10.3225,"bed"],
    [11.9981,0.72,-10.3225,"bed"],
    [8.7605,5.72,-10.3225,"bed"],
    [9.9505,5.72,-10.3225,"bed"],
    [-0.3683,5.72,-9.9332,"bed"],
    [-0.3683,5.72,-8.7432,"bed"],
    [-12.628,5.72,-7.624,"bed"],
    [-12.628,5.72,-8.814,"bed"],
    [-12.6282,5.72,8.138,"bed"],
    [-12.6282,5.72,6.948,"bed"],
    [2.6393,5.72,10.052,"bed"],
    [2.6393,5.72,8.862,"bed"],
    [12.7686,5.72,7.001,"bed"],
    [12.7686,5.72,8.191,"bed"],
    [-0.3683,5.72,9.0782,"bed"],
    [-0.3683,5.72,10.2682,"bed"],
    [2.6392,0.55,-8.2435,"bed"],
    [-11.2963,0.563,10.1381,"seat"],
    [-11.2963,0.563,9.2411,"seat"],
    [-11.2963,0.563,8.3441,"seat"],
    [-9.7827,0.563,11.4094,"seat"],
    [-6.7668,0.563,8.3441,"seat"],
    [-6.7668,0.563,9.2411,"seat"],
    [-6.7668,0.563,10.1381,"seat"],
    [-8.2404,0.563,11.4094,"seat"],
    [-2.862,0.575,9.1352,"seat"],
    [-2.862,0.575,8.3358,"seat"],
    [-2.862,0.575,7.5267,"seat"],
    [4.8241,0.575,7.4191,"seat"],
    [4.8241,0.575,8.2186,"seat"],
    [4.8241,0.575,9.0276,"seat"],
    [14.5075,0.563,13.8842,"seat"],
    [14.5075,0.563,14.7812,"seat"],
    [11.8986,0.563,14.78,"seat"],
    [11.8986,0.563,13.883,"seat"],
    [-26.165,0.593,-3.964,"seat"],
    [-26.165,0.593,-5,"seat"],
    [-26.165,0.593,-6.036,"seat"],
    [-19.036,0.593,19.555,"seat"],
    [-18,0.593,19.555,"seat"],
    [-16.964,0.593,19.555,"seat"],
    [26.165,0.593,-6.036,"seat"],
    [26.165,0.593,-5,"seat"],
    [26.165,0.593,-3.964,"seat"],
    [16.964,0.593,19.555,"seat"],
    [18,0.593,19.555,"seat"],
    [19.036,0.593,19.555,"seat"],
    [-1.036,0.593,27.445,"seat"],
    [0,0.593,27.445,"seat"],
    [1.036,0.593,27.445,"seat"],
    [-8.601,0.668,-0.394,"seat"],
    [-8.601,0.668,0.756,"seat"],
    [-8.601,0.668,1.906,"seat"],
    [8.99,0.668,5.301,"seat"],
    [10.14,0.668,5.301,"seat"],
    [11.29,0.668,5.301,"seat"]
  ];
  // One workstation per member of a group of six. Desks 3–6 stand in a row
  // in the next room until someone moves them. Older profiles saved two.
  const DESKS=['desk1','desk2','desk3','desk4','desk5','desk6'];
  const homes = [
    {x:11.965,z:.694,r:0},{x:13.325,z:.694,r:0},
    {x:9.05,z:-6.2,r:2},{x:10.45,z:-6.2,r:2},{x:11.85,z:-6.2,r:2},{x:13.25,z:-6.2,r:2}
  ];
  const defaults = () => DESKS.map((id,i)=>({id,x:homes[i].x,z:homes[i].z,y:0,r:homes[i].r}));
  const facing = [[0,1],[1,0],[0,-1],[-1,0]];
  function parts({x,z,y,r}) {
    const [dx,dz]=facing[r];
    const piece=(w,d,offset)=>[x+dx*offset,z+dz*offset,r%2?d:w,r%2?w:d,y/5];
    return [piece(.672,.41,0),piece(.338,.335,.77)];
  }
  function overlaps(a,b,gap=0) {
    return (b[4]===-1||a[4]===b[4]) &&
      Math.abs(a[0]-b[0])<a[2]+b[2]+gap &&
      Math.abs(a[1]-b[1])<a[3]+b[3]+gap;
  }
  function allowed(piece) {
    const [x,z,hw,hd]=piece;
    return x-hw>=-14.16 && x+hw<=14.35 && z-hd>=-11.79 && z+hd<=12.01 &&
      !(x+hw>11.31 && z+hd>-4.96 && z-hd<-.005) &&
      !clear.some(b=>overlaps(piece,b)) && !solid.some(b=>overlaps(piece,b,.027));
  }
  const clash=(p,q)=>{const a=parts(p),b=parts(q);return a.some(u=>b.some(v=>overlaps(u,v,.01)))};
  function check(input) {
    if (!Array.isArray(input)||input.length<2||input.length>DESKS.length) return null;
    const placed=[];
    for (const id of DESKS) {
      const pose=input.find(a=>a?.id===id);
      if (!pose) continue;
      const {x,z,y,r}=pose;
      if (!Number.isFinite(x)||!Number.isFinite(z)||(y!==0&&y!==5)||
          !Number.isInteger(r)||r<0||r>3||!parts(pose).every(allowed)) return null;
      const next={id,x,z,y,r};
      if (placed.some(q=>clash(next,q))) return null;
      placed.push(next);
    }
    if (!placed.some(q=>q.id==='desk1')||!placed.some(q=>q.id==='desk2')) return null;
    // Fill missing desks from the free home spots, never on top of a moved one.
    for (const id of DESKS) {
      if (placed.some(q=>q.id===id)) continue;
      const spot=homes.map(h=>({id,x:h.x,z:h.z,y:0,r:h.r})).find(h=>!placed.some(q=>clash(h,q)));
      if (!spot) return null;
      placed.push(spot);
    }
    return DESKS.map(id=>placed.find(q=>q.id===id));
  }
  function location(id,layout) {
    if(lids.has(id))return lids.get(id);
    if (DESKS.includes(id)) {
      const p=(check(layout)||defaults()).find(q=>q.id===id);
      const [dx,dz]=facing[p.r];
      return {x:p.x+.738*dx,z:p.z+.738*dz,y:p.y+.624,kind:'seat'};
    }
    if (typeof id!=='string'||!/^s(?:0|[1-9]\d?)$/.test(id)) return null;
    const slot=seats[Number(id.slice(1))];
    if (!slot) return null;
    const [x,y,z,kind]=slot;
    return {x,y,z,kind};
  }
  function move(pose,layout,peers=[]) {
    if (!DESKS.includes(pose?.id)||!Array.isArray(layout)||layout.length!==DESKS.length) return null;
    const next=check(layout.map(q=>q?.id===pose.id?pose:q));
    if (!next) return null;
    const boxes=parts(pose);
    for (const p of peers) {
      if (p && Math.abs((p.h??p.y??0)-pose.y)<2.4 &&
          boxes.some(b=>Math.abs(b[0]-p.x)<b[2]+.45 && Math.abs(b[1]-p.z)<b[3]+.45)) return null;
    }
    return next;
  }
  return {normalize:input=>check(input)||defaults(),location,move,solid};
})();
function normalizeLayout(layout) { return clubPlan.normalize(layout); }
function clubLocation(id,layout) { return clubPlan.location(id,layout); }
function clubPlacement(pose,layout,peers) { return clubPlan.move(pose,layout,peers); }



  function clubResult(r,game,winners){
    const id=hex(10);
    for(const p of r.people)if(winners.includes(p.seat))send(p,{t:'win',id,game});
  }

  // BEGIN CLUB CHESS
  // The engine stays in this process. Peers submit coordinates; moves,
  // captures, SAN history and whose turn it is come from the same game.
  const ClubChess=require('chess.js').Chess;
  function chessPlayer(t,seat){return t.players.find(q=>q.seat===seat)}
  function chessLobby(players,message){
    const t={owner:(players.find(q=>!q.bot)||players[0]).seat,
      players:players.map(({seat,name,bot,level},i)=>({seat,name,color:i?'b':'w',...(bot?{bot:true,level}:{})})),
      phase:'lobby',message,engine:new ClubChess(),history:[],offer:'',last:null};
    chessPosition(t);
    return t;
  }
  function chessPosition(t){
    const engine=t.engine,color=engine.turn();
    t.board={};t.check='';t.actor='';t.legal=[];
    const check=engine.inCheck();
    for(const rank of engine.board())for(const piece of rank)if(piece){
      t.board[piece.square]=piece.color+piece.type;
      if(check&&piece.color===color&&piece.type==='k')t.check=piece.square;
    }
    if(t.phase==='play'){
      t.actor=t.players.find(q=>q.color===color).seat;
      t.legal=engine.moves({verbose:true}).map(({from,to,promotion})=>promotion?{from,to,promotion}:{from,to});
    }
  }
  function chessSend(r,p){
    const t=r.chess;
    if(!t)return send(p,{t:'chess',table:null});
    const me=chessPlayer(t,p.seat),actions=[];
    const add=(op,label)=>actions.push({op,label});
    if(!me){
      if(t.phase==='lobby'&&t.players.length<2)add('join','Сесть за стол');
    }else{
      if(me.seat===t.owner&&t.players.length===2){
        if(t.phase==='lobby')add('start','Начать партию');
        if(t.phase==='end')add('next','Реванш');
      }
      if(me.seat===t.owner&&t.phase==='lobby'&&t.players.length===1){
        add('bot1','Бот · лёгкий');add('bot2','Бот · средний');add('bot3','Бот · сильный');
      }
      if(me.seat===t.owner&&t.phase!=='play'&&t.players.some(q=>q.bot))add('unbot','Убрать бота');
      if(t.phase==='play'){
        if(!t.offer)add('draw','Предложить ничью');
        else if(t.offer!==me.seat){add('draw','Принять ничью');add('decline','Отклонить')}
        add('resign','Сдаться');
      }
      add('leave','Встать из-за стола');
    }
    send(p,{t:'chess',table:{owner:t.owner,players:t.players,phase:t.phase,actor:t.actor,rev:t.rev,
      message:t.message,actions,legal:p.seat===t.actor?t.legal:[],board:t.board,last:t.last,check:t.check,history:t.history}});
  }
  function chessPublish(r){
    r.chess.rev=r.chessSeq=(r.chessSeq||0)+1;
    for(const p of r.people)chessSend(r,p);
    chessBots(r);
  }
  // 18.7 · Chess bot. It searches the real position a few plies deep; the
  // easy level looks one move ahead and sometimes picks a weaker move.
  // chess.js internals (_moves/_makeMove/_undoMove, 0x88 board) skip SAN
  // formatting; that keeps a 3-ply search well under the bot's 0.8 s pause.
  const CHESS_VALUE={p:100,n:310,b:325,r:500,q:900,k:0};
  function chessEval(engine,color){
    let score=0;
    const board=engine._board;
    for(let i=0;i<128;i++){
      if(i&0x88){i+=7;continue}
      const q=board[i];if(!q)continue;
      const x=i&15,y=i>>4;
      let v=CHESS_VALUE[q.type];
      if(q.type==='n'||q.type==='b')v+=10-3*(Math.abs(3.5-x)+Math.abs(3.5-y));
      else if(q.type==='p')v+=(q.color==='w'?6-y:y-1)*(x===3||x===4?8:x===2||x===5?3:1);
      else if(q.type==='k')v+=(q.color==='w'?y===7:y===0)?10:0;
      score+=q.color===color?v:-v;
    }
    return score;
  }
  function chessSearch(engine,depth,alpha,beta,budget){
    if(depth===0||--budget.n<0)return chessEval(engine,engine._turn);
    const moves=engine._moves({legal:true});
    if(!moves.length)return engine._isKingAttacked(engine._turn)?-100000-depth:0;
    moves.sort((a,b)=>(b.captured?CHESS_VALUE[b.captured]:0)-(a.captured?CHESS_VALUE[a.captured]:0));
    for(const mv of moves){
      engine._makeMove(mv);
      const v=-chessSearch(engine,depth-1,-beta,-alpha,budget);
      engine._undoMove();
      if(v>alpha)alpha=v;
      if(alpha>=beta)break;
    }
    return alpha;
  }
  const chessSquare=i=>'abcdefgh'[i&15]+(8-(i>>4));
  function chessBotMove(fen,level,random=Math.random){
    const engine=new ClubChess(fen),depth=[1,1,2,3][level]||2,budget={n:60000};
    const moves=engine._moves({legal:true}),scored=[];
    for(const mv of moves){
      engine._makeMove(mv);
      const v=-chessSearch(engine,depth-1,-Infinity,Infinity,budget);
      engine._undoMove();
      scored.push({mv,v:v+random()*(level===1?60:level===2?14:4)});
    }
    scored.sort((a,b)=>b.v-a.v);
    // Human-like slips: the easy bot often, the medium bot rarely.
    const slip=level===1?random()<.3:level===2?random()<.07:false;
    const pick=slip&&scored.length>1?scored[1+Math.floor(random()*Math.min(3,scored.length-1))]:scored[0];
    const move={from:chessSquare(pick.mv.from),to:chessSquare(pick.mv.to)};
    if(pick.mv.promotion)move.promotion=pick.mv.promotion;
    return move;
  }
  function chessBots(r){
    const t=r.chess;
    if(!t||t.phase!=='play')return;
    const bot=t.players.find(q=>q.bot);
    if(!bot||t.botRev===t.rev)return;
    const answer=t.offer&&t.offer!==bot.seat,moving=t.actor===bot.seat;
    if(!answer&&!moving)return;
    t.botRev=t.rev;
    const rev=t.rev,timer=setTimeout(()=>{
      if(r.chess!==t||t.rev!==rev||t.phase!=='play')return;
      const user={seat:bot.seat,name:bot.name,bot:true,ws:{readyState:3}};
      if(t.offer&&t.offer!==bot.seat){
        const losing=chessEval(t.engine,bot.color)<-250;
        return chess(r,user,{t:'chess',op:losing?'draw':'decline',rev});
      }
      chess(r,user,{t:'chess',op:'move',...chessBotMove(t.engine.fen(),bot.level),rev});
    },800+Math.floor(Math.random()*700));
    timer.unref?.();
  }
  function chessReset(r){
    if(!r.chess)return;
    r.chess=null;all(r,{t:'chess',table:null});
  }
  function chessLeave(r,p){
    const t=r.chess;
    if(!t||!chessPlayer(t,p.seat))return;
    const rest=t.players.filter(q=>q.seat!==p.seat);
    if(!rest.some(q=>!q.bot))return chessReset(r);
    r.chess=chessLobby(rest,t.phase==='play'?'Соперник вышел. Партия отменена.':'Ждём соперника.');
    chessPublish(r);
  }
  function chessFinish(r,message,winner){
    const t=r.chess;
    if(t.phase!=='play')return;
    t.phase='end';t.actor='';t.offer='';t.legal=[];
    t.message=message+(winner?' Победа · '+winner.name:'');
    clubResult(r,'chess',winner?[winner.seat]:[]);
  }
  function chessTurn(t){
    return t.engine.turn()==='w'?'Ход белых.':'Ход чёрных.';
  }
  function chess(r,p,m){
    if(r.play!=='hq'||!(r.people.has(p)||p.bot&&r.chess?.players.some(q=>q.bot&&q.seat===p.seat))||m?.t!=='chess')return;
    const t=r.chess,seat=p.seat,me=t&&chessPlayer(t,seat);
    if(m.op==='watch')return chessSend(r,p);
    if(m.op==='leave')return chessLeave(r,p);
    if(m.rev!=null&&m.rev!==(t?.rev??0))return chessSend(r,p);
    if(m.op==='join'){
      if(me)return chessSend(r,p);
      if(t&&t.players.length>=2)return bad(p,'Оба места заняты. Можно наблюдать за партией.');
      r.chess=chessLobby([...(t?.players||[]),{seat,name:p.name}],t?'Оба игрока готовы.':'Ждём соперника.');
      return chessPublish(r);
    }
    if(!me)return;
    if(/^bot[123]$/.test(m.op)){
      if(t.owner!==seat||t.phase!=='lobby'||t.players.length!==1)return;
      const level=Number(m.op[3]);
      r.chess=chessLobby([...t.players,{seat:'B1',name:'Бот · '+['','лёгкий','средний','сильный'][level],bot:true,level}],'Бот готов. Начинай партию.');
      return chessPublish(r);
    }
    if(m.op==='unbot'){
      if(t.owner!==seat||t.phase==='play'||!t.players.some(q=>q.bot))return;
      r.chess=chessLobby(t.players.filter(q=>!q.bot),'Ждём соперника.');
      return chessPublish(r);
    }
    if(m.op==='start'||m.op==='next'){
      if(t.owner!==seat||t.players.length!==2||t.phase!==(m.op==='start'?'lobby':'end'))return;
      if(m.op==='next')for(const q of t.players)q.color=q.color==='w'?'b':'w';
      t.engine=new ClubChess();t.phase='play';t.last=null;t.offer='';t.history=[];
      t.message=chessTurn(t);chessPosition(t);return chessPublish(r);
    }
    if(t.phase!=='play')return;
    const opponent=t.players.find(q=>q!==me);
    if(m.op==='resign'){
      chessFinish(r,me.name+' сдаётся.',opponent);
    }else if(m.op==='draw'){
      if(t.offer===seat)return;
      if(t.offer)chessFinish(r,'Ничья по соглашению.');
      else{t.offer=seat;t.message=me.name+' предлагает ничью. '+chessTurn(t)}
    }else if(m.op==='decline'){
      if(!t.offer||t.offer===seat)return;
      t.offer='';t.message='Партия продолжается. '+chessTurn(t);
    }else if(m.op==='move'){
      if(t.actor!==seat)return;
      const move=t.legal.find(a=>a.from===m.from&&a.to===m.to&&a.promotion===m.promotion);
      if(!move)return bad(p,'Выбери допустимый ход.');
      const engine=t.engine,played=engine.move(move);
      t.history.push(played.san);t.last={from:played.from,to:played.to};
      if(t.offer!==seat)t.offer='';
      chessPosition(t);
      if(engine.isCheckmate())chessFinish(r,played.san+' · Мат!',me);
      else if(engine.isStalemate())chessFinish(r,'Ничья. Пат.');
      else if(engine.isInsufficientMaterial())chessFinish(r,'Ничья. Недостаточно фигур для мата.');
      else if(engine.isThreefoldRepetition())chessFinish(r,'Ничья. Троекратное повторение позиции.');
      else if(engine.isDrawByFiftyMoves())chessFinish(r,'Ничья по правилу 50 ходов.');
      else t.message=played.san+(t.check?' · Шах! ':' · ')+chessTurn(t)+(t.offer?' Предложена ничья.':'');
    }else return;
    chessPublish(r);
  }
  // END CLUB CHESS

  // A break belongs to the current HQ room. Seats are opt-in; observers
  // can keep using their desks. Only the server clock changes the phase.
  function clubHideView(r){
    const h=r.hiding;
    if(!h)return null;
    return {owner:h.owner,players:[...h.players],phase:h.phase,seeker:h.seeker,ready:[...h.ready],
      ...(h.memory?{memory:true,props:{...h.props},revealed:[...h.revealed],hits:{...h.hits}}:{}),
      caught:[...h.caught],left:Math.max(0,Math.ceil((h.until-Date.now())/1000)),reason:h.reason};
  }
  function clubHideReset(r){
    if(!r.hiding)return;
    clearTimeout(r.hiding.timer);
    r.hiding=null;
    all(r,{t:'hiding',run:null});
  }
  function clubHidePublish(r,morph=false,reveal=''){
    const h=r.hiding;
    if(!h)return;
    clearTimeout(h.timer);
    // Coalesce rotations across the whole room. The regular countdown
    // timer also delivers the final angle, even when updates stop.
    const wait=morph?Math.max(0,(h.nextProp||0)-Date.now()):0;
    if(wait)h.deferred=true;
    else{
      if(morph||h.deferred){h.nextProp=Date.now()+100;h.deferred=false}
      if(h.memory)for(const pos of Object.values(h.origins))pos.sent=true;
      all(r,{t:'hiding',run:clubHideView(r),...(reveal?{op:'reveal',to:reveal}:{})});
    }
    // Align updates with the deadline instead of accumulating timer drift.
    const delay=Math.max(1,h.until-Date.now());
    h.timer=setTimeout(()=>{
      if(r.hiding!==h)return;
      if(r.play!=='hq')return clubHideReset(r);
      if(h.until<=Date.now())clubHideAdvance(r);
      else clubHidePublish(r);
    },Math.min(wait||1000,(delay-1)%1000+1));
    h.timer.unref();
  }
  function clubHideFinish(r,reason){
    const h=r.hiding;
    if(h.memory){h.props={};h.origins={}}
    h.phase='end';h.ready=[];h.reason=reason;h.until=Date.now()+8000;
    clubHidePublish(r);
  }
  function clubHideAdvance(r){
    const h=r.hiding;
    if(!h||h.until>Date.now())return;
    if(h.phase==='invite'||h.phase==='end')return clubHideReset(r);
    if(h.phase==='hide'){
      h.phase='seek';h.ready=[];h.until+=h.memory?180000:120000;
      if(h.until>Date.now())return clubHidePublish(r);
    }
    clubHideFinish(r,'Время вышло! Прячущиеся победили.');
  }
  function clubHideCheckReady(r){
    const h=r.hiding;
    if(h.phase==='hide'&&h.players.every(id=>id===h.seeker||h.ready.includes(id))){
      // Only shorten the hiding phase. Use the same transition as a timer
      // expiry so the seeker still gets the full search interval.
      h.until=Math.min(h.until,Date.now());
      return clubHideAdvance(r);
    }
    clubHidePublish(r);
  }
  function clubHideLeave(r,seat){
    const h=r.hiding;
    if(!h||!h.players.includes(seat))return;
    if(h.phase==='end'||h.owner===seat&&h.phase==='invite')return clubHideReset(r);
    clubReveal(r,seat,false);
    if(h.memory){h.revealed=h.revealed.filter(id=>id!==seat);delete h.hits[seat]}
    h.players=h.players.filter(id=>id!==seat);
    h.ready=h.ready.filter(id=>id!==seat);
    h.caught=h.caught.filter(id=>id!==seat);
    if(h.owner===seat)return clubHideFinish(r,'Организатор завершил прятки.');
    if(h.phase!=='invite'){
      if(h.seeker===seat)return clubHideFinish(r,'Ищущий вышел из игры.');
      if(h.players.length<2)return clubHideFinish(r,'Остался один игрок.');
      if(h.caught.length===h.players.length-1)return clubHideFinish(r,'Ищущий нашёл всех!');
    }
    clubHideCheckReady(r);
  }
  function clubHideExit(r,p){
    if(p===r.owner)return clubHideReset(r);
    clubHideLeave(r,p.seat);
  }
  function clubReveal(r,seat,notify=true){
    const h=r.hiding;
    if(!h?.props?.[seat])return;
    const sent=h.origins[seat].sent;
    delete h.props[seat];delete h.origins[seat];
    // Cancelling a pending, unseen disguise needs no extra broadcast.
    if(notify&&sent)clubHidePublish(r);
  }
  function clubMorph(r,p,m,busy){
    const h=r.hiding,seat=p.seat,pos=p.pos;
    if(!h.memory||!['hide','seek'].includes(h.phase)||h.seeker===seat||h.revealed.includes(seat))return;
    if(m.kind==='')return clubReveal(r,seat);
    const valid=!r.map||r.map==='town'?['chair','sofa','bush','tree'].includes(m.kind):
      [1,2,3,4].some(i=>m.kind===r.map+i);
    if(!pos||busy(seat)||!valid)return;
    const angle=m.yaw===undefined?pos.yaw:m.yaw;
    if(!Number.isFinite(angle))return;
    const yaw=Math.round(Math.atan2(Math.sin(angle),Math.cos(angle))*1000)/1000;
    const prev=h.props[seat];
    if(prev?.kind===m.kind&&prev.yaw===yaw)return;
    // Never reset this origin by rotating or changing models.
    h.origins[seat]??={x:pos.x,z:pos.z,h:pos.h};
    h.props[seat]={kind:m.kind,yaw};
    clubHidePublish(r,true);
  }
  // Moving out of a prop is reversible. Being discovered by the seeker
  // locks the disguise for this round, even if the runner escapes for a while.
  function memoryTarget(r,p,target){
    const h=r.hiding,a=p.pos,b=target?.pos;
    if(!h?.memory||h.phase!=='seek'||h.until<=Date.now()||h.seeker!==p.seat||
       !a||!b||target===p||!h.players.includes(target.seat)||h.caught.includes(target.seat)||
       r.spots[p.seat]||Object.values(r.locks).includes(p.seat)||Math.abs(a.h-b.h)>=1.45)return false;
    const dx=b.x-a.x,dz=b.z-a.z;
    return -Math.sin(a.yaw)*dx-Math.cos(a.yaw)*dz>=.55*Math.hypot(dx,dz);
  }
  function memoryFind(r,id,hit){
    const h=r.hiding,first=!h.revealed.includes(id);
    if(first){
      clubReveal(r,id,false);
      h.revealed.push(id);h.hits[id]=0;
    }else if(!hit)return;
    if(hit&&++h.hits[id]===3){
      h.caught.push(id);
      if(h.caught.length===h.players.length-1)return clubHideFinish(r,'Ищущий догнал всех!');
    }
    clubHidePublish(r,false,first?id:'');
  }
  function clubHide(r,p,m){
    if(r.play!=='hq'||m.t!=='hiding'||!r.people.has(p))return;
    clubHideAdvance(r);
    const seat=p.seat,h=r.hiding,op=m.op;
    const busy=id=>Boolean(r.spots[id])||Object.values(r.locks).includes(id);
    if(op==='invite'||op==='join'){
      if(busy(seat))return bad(p,'Сначала встань или поставь стол.');
      if(op==='invite'){
        if(h&&h.phase!=='end')return bad(p,'В этом доме уже предложили прятки.');
        if(h)clearTimeout(h.timer);
        r.hiding={owner:seat,players:[seat],phase:'invite',seeker:'',caught:[],ready:[],reason:'',until:Date.now()+60000};
        if(m.memory===true)Object.assign(r.hiding,{memory:true,props:{},origins:{},revealed:[],hits:{}});
      }else{
        if(!h||h.phase!=='invite'||h.players.includes(seat)||h.players.length>=6)return;
        h.players.push(seat);
      }
      return clubHidePublish(r);
    }
    if(!h||!h.players.includes(seat))return;
    if(op==='leave')return clubHideLeave(r,seat);
    if(op==='ready'){
      if(h.phase!=='hide'||seat===h.seeker||h.ready.includes(seat))return;
      h.ready.push(seat);
      return clubHideCheckReady(r);
    }
    if(op==='morph')return clubMorph(r,p,m,busy);
    if(op==='start'){
      if(h.phase!=='invite'||seat!==h.owner)return;
      if(h.players.length<2)return bad(p,'Дождись ещё хотя бы одного игрока.');
      if(h.players.some(busy))return bad(p,'Все участники должны встать и поставить столы.');
      // Stable seat order keeps the turn fair even if the same people
      // join the next round in a different order.
      const order=[...r.people].map(q=>q.seat).filter(id=>h.players.includes(id));
      const last=order.indexOf(r.lastSeeker);
      h.seeker=last<0?seat:order[(last+1)%order.length];
      r.lastSeeker=h.seeker;
      h.phase='hide';h.until=Date.now()+(h.memory?60000:20000);
      return clubHidePublish(r);
    }
    if((op!=='catch'&&!(op==='reveal'&&h.memory))||h.phase!=='seek'||seat!==h.seeker||busy(seat))return;
    const id=m.to;
    if(id===seat||!h.players.includes(id)||h.caught.includes(id))return;
    const a=p.pos,target=[...r.people].find(q=>q.seat===id),b=target?.pos;
    if(!a||!b||Math.abs(a.h-b.h)>=1.45)return;
    const dx=b.x-a.x,dz=b.z-a.z,d=Math.hypot(dx,dz);
    if(d>=(h.props?.[id]?3.2:2.35))return;
    if(h.memory){
      if(memoryTarget(r,p,target))memoryFind(r,id,false);
      return;
    }
    h.caught.push(id);
    if(h.caught.length===h.players.length-1)return clubHideFinish(r,'Ищущий нашёл всех!');
    clubHidePublish(r);
  }
  // BEGIN MONSTER ROOM
  // 18.7 · "Монстр-яйцо" at the nest. The server owns roles, bots, catches
  // and the clock; clients only draw. Catches by a human monster use the
  // same lag compensation as duel hits.
  let monsterMap=null;
  // The arena walls the client sends: [x,z,halfWidth,halfDepth] in world metres.
  function monsterArena(list){
    if(!Array.isArray(list)||list.length<4||list.length>800)return null;
    const A=MONSTER_DUST,out=[];
    for(const b of list){
      if(!Array.isArray(b)||b.length!==4||!b.every(Number.isFinite))return null;
      const [x,z,hw,hd]=b;
      if(hw<=0||hd<=0||hw>60||hd>60||x<A.x0-45||x>A.x1+45||z<A.z0-45||z>A.z1+45)return null;
      out.push([x,z,hw,hd,0]);
    }
    return out;
  }
  const monsterBots=['Цыпа','Желток','Скорлупка','Омлет','Пашот'];
  function monsterView(r){
    const g=r.monster;if(!g)return null;
    return {phase:g.phase,mode:g.mode,owner:g.owner,monster:g.monster,caught:[...g.caught],reason:g.reason,
      left:Math.max(0,Math.ceil(((g.phase==='play'?g.until:g.phase==='hatch'?g.start:g.until)-Date.now())/1000)),
      players:g.players.map(q=>({seat:q.seat,name:q.name,role:q.role,...(q.bot?{bot:true}:{})})),
      bots:Object.values(g.bots).map(b=>({id:b.id,x:Math.round(b.x*100)/100,z:Math.round(b.z*100)/100,yaw:Math.round((b.yaw||0)*100)/100,
        run:b.path?.length?1:0,caught:g.caught.includes(b.id)?1:0}))};
  }
  function monsterPublish(r){if(r.monster)all(r,{t:'monster',state:monsterView(r)})}
  function monsterReset(r){
    const g=r.monster;if(!g)return;
    clearInterval(g.tick);r.monster=null;all(r,{t:'monster',state:null});
  }
  function monsterEnd(r,reason){
    const g=r.monster;if(!g||g.phase==='end')return;
    clearInterval(g.tick);g.tick=null;
    g.phase='end';g.reason=reason;g.until=Date.now()+8000;
    for(const b of Object.values(g.bots))b.path=[];
    monsterPublish(r);
    const end=setTimeout(()=>{if(r.monster===g&&g.phase==='end')monsterReset(r)},8000);end.unref?.();
  }
  const monsterRunners=g=>g.players.filter(q=>q.seat!==g.monster);
  function monsterCatch(r,id,by){
    const g=r.monster;
    if(g.caught.includes(id))return;
    g.caught.push(id);
    all(r,{t:'monster',op:'caught',id,by});
    if(monsterRunners(g).every(q=>g.caught.includes(q.seat)))monsterEnd(r,'Монстр поймал всех!');
  }
  function monsterTick(r){
    const g=r.monster;if(!g)return;
    const now=Date.now(),dt=Math.min(.25,(now-(g.last||now))/1000)||.1;g.last=now;
    if(r.play!=='hq'||r.map&&r.map!=='town')return monsterReset(r);
    if(g.phase==='hatch'){if(now>=g.start){g.phase='play';monsterPublish(r)}return}
    if(g.phase!=='play')return;
    if(now>=g.until)return monsterEnd(r,'Время вышло. Бегуны продержались!');
    const grid=g.grid;
    const person=seat=>[...r.people].find(q=>q.seat===seat);
    // Humans are perceived as they were ~0.3 s ago: a human reaction time.
    const late=q=>{const old=(q.trail||[]).filter(v=>now-v.at>=300).at(-1);return old||q.pos};
    const runners=[];
    for(const q of monsterRunners(g)){
      if(g.caught.includes(q.seat))continue;
      if(q.bot){const b=g.bots[q.seat];runners.push({id:q.seat,x:b.x,z:b.z,bot:b});continue}
      const p=person(q.seat);if(!p?.pos)continue;
      const A=grid.area,inside=p.pos.h<2&&p.pos.x>A.x0&&p.pos.x<A.x1&&p.pos.z>A.z0&&p.pos.z<A.z1;
      // Leaving the ground floor counts as caught after five seconds.
      if(!inside){q.away??=now;if(now-q.away>5000){monsterCatch(r,q.seat,'zone');if(!r.monster||g.phase!=='play')return}}
      else q.away=null;
      const seen=late(p);runners.push({id:q.seat,x:seen.x,z:seen.z,now:p.pos});
    }
    const monster=g.monster==='BOT'?g.bots.BOT:person(g.monster)?.pos;
    if(!monster)return;
    if(g.monster==='BOT'){
      monsterThink(grid,monster,runners,now);
      monsterStep(grid,monster,monster.path,MONSTER.speed,dt);
      for(const q of runners){
        const at=q.now||q;
        if(Math.hypot(at.x-monster.x,at.z-monster.z)<MONSTER.reach){monsterCatch(r,q.id,'BOT');if(!r.monster||g.phase!=='play')return}
      }
    }
    for(const q of runners)if(q.bot){
      runnerThink(grid,q.bot,monster,now);
      monsterStep(grid,q.bot,q.bot.path,MONSTER.runner,dt);
    }
    if(now-(g.sent||0)>=100){g.sent=now;monsterPublish(r)}
  }
  function monsterStart(r){
    const g=r.monster,{randomInt}=require('node:crypto');
    const want=g.players.filter(q=>q.role==='monster');
    g.mode=want.length?'one':'ai';
    g.monster=want.length?want[randomInt(want.length)].seat:'BOT';
    for(const q of g.players)if(q.seat!==g.monster)q.role='runner';
    // Few people: bots join the runners so nobody runs alone.
    let k=0;
    while(monsterRunners(g).length<3&&k<monsterBots.length){
      // Chicks start spread over the ground floor, at least 8 m from the nest.
      const grid=g.grid,free=[];
      for(let c=0;c<grid.open.length;c++)if(grid.open[c]){const q=monsterPoint(grid,c);if(Math.hypot(q.x-g.nest.x,q.z-g.nest.z)>8)free.push(q)}
      const id='E'+(k+1),start=free.length?free[randomInt(free.length)]:monsterPoint(grid,monsterSnap(grid,g.nest.x+[-2.6,2.6,0,-1.6,1.6][k],g.nest.z+[1.2,1.2,-2.4,-2,-2][k]));
      g.players.push({seat:id,name:monsterBots[k],role:'runner',bot:true});
      g.bots[id]={id,...start,yaw:0,path:[]};k++;
    }
    if(g.monster==='BOT'){const n=monsterPoint(g.grid,monsterSnap(g.grid,g.nest.x,g.nest.z));g.bots.BOT={id:'BOT',x:n.x,z:n.z,yaw:0,path:[]}}
    g.phase='hatch';g.start=Date.now()+3000;g.until=g.start+120000;g.caught=[];g.last=Date.now();
    g.tick=setInterval(()=>monsterTick(r),50);g.tick.unref?.();
    monsterPublish(r);
  }
  function monsterNear(p,nest){
    return p.pos&&p.pos.h<2&&Math.hypot(p.pos.x-nest.x,p.pos.z-nest.z)<3.2;
  }
  function monsterLeave(r,seat){
    const g=r.monster;if(!g||!g.players.some(q=>q.seat===seat))return;
    g.players=g.players.filter(q=>q.seat!==seat);
    const humans=g.players.filter(q=>!q.bot);
    if(!humans.length)return monsterReset(r);
    if(g.owner===seat)g.owner=humans[0].seat;
    if(g.phase==='lobby')return monsterPublish(r);
    if(seat===g.monster)return monsterEnd(r,'Монстр ушёл из игры.');
    if(monsterRunners(g).every(q=>g.caught.includes(q.seat)))return monsterEnd(r,'Монстр поймал всех!');
    monsterPublish(r);
  }
  function monsterMessage(r,p,m){
    if(r.play!=='hq'||!r.people.has(p)||r.map&&r.map!=='town')return;
    const g=r.monster,seat=p.seat,me=g?.players.find(q=>q.seat===seat);
    if(m.op==='watch')return send(p,{t:'monster',state:monsterView(r)});
    if(m.op==='leave')return monsterLeave(r,seat);
    if(m.op==='open'){
      const role=m.role==='monster'?'monster':'runner';
      if(g&&g.phase!=='end'&&g.phase!=='lobby'){
        // E at the nest during a round: leave and become yourself again.
        if(me)return monsterLeave(r,seat);
        return bad(p,'Раунд уже идёт. Дождись следующего.');
      }
      // The Dust arena when the client sends its walls; the townhouse floor otherwise.
      const boxes=monsterArena(m.arena),nest=boxes?MONSTER_DUST.nest:(g?.nest||MONSTER.nest);
      if(!monsterNear(p,g?.nest||nest)&&m.invite!==true)return bad(p,'Подойди к гнезду.');
      if(!g||g.phase==='end'){
        if(g)monsterReset(r);
        r.monster={phase:'lobby',owner:seat,players:[],bots:{},caught:[],mode:'',monster:'',reason:'',until:0,nest,
          grid:boxes?monsterGrid(boxes,MONSTER_DUST):(monsterMap??=monsterGrid())};
      }
      const h=r.monster,q=h.players.find(v=>v.seat===seat);
      if(q)q.role=role;
      else{
        if(h.players.filter(v=>!v.bot).length>=6)return bad(p,'Уже шесть игроков.');
        h.players.push({seat,name:p.name,role});
      }
      return monsterPublish(r);
    }
    if(!me)return;
    if(m.op==='invite'){
      const now=Date.now();
      if(now-(g.invited||0)<4000)return;
      g.invited=now;
      for(const q of r.people)if(!g.players.some(v=>v.seat===q.seat))send(q,{t:'monster',op:'invite',from:p.name});
      return;
    }
    if(m.op==='start'){
      if(g.phase!=='lobby'||g.owner!==seat)return;
      if(r.hiding&&r.hiding.phase!=='end')return bad(p,'Сначала закончите прятки.');
      return monsterStart(r);
    }
    if(m.op==='catch'){
      if(g.phase!=='play'||g.monster!==seat||!p.pos)return;
      const id=m.to,q=g.players.find(v=>v.seat===id);
      if(!q||q.seat===seat||g.caught.includes(id))return;
      const near=v=>Math.abs(v.h-p.pos.h)<1.45&&Math.hypot(v.x-p.pos.x,v.z-p.pos.z)<=MONSTER.hand;
      if(q.bot){const b=g.bots[id];if(!near({...b,h:0}))return}
      else if(!seenAt([...r.people].find(v=>v.seat===id),near))return;
      monsterCatch(r,id,seat);
      if(r.monster===g&&g.phase==='play')monsterPublish(r);
    }
  }
  // END MONSTER ROOM
  // BEGIN CLUB DURAK
  // All dealing, hidden hands and turn order live on the server. A seat is
  // always taken from the connection, never from an incoming card command.
  // Bots sit in seats B1…B6. They never own a table and never hold a socket.
  const BOT_NAMES=['Ася','Гоша','Нил','Роза','Тим','Ваня'];
  function botSeat(players){
    for(let k=1;k<=6;k++)if(!players.some(q=>q.seat==='B'+k))return {seat:'B'+k,name:'Бот '+BOT_NAMES[k-1],bot:true};
  }
  const botWait=()=>800+Math.floor(Math.random()*700);
  const botUser=q=>({seat:q.seat,name:q.name,bot:true,ws:{readyState:3}});
  const durakRank=c=>['6','7','8','9','10','J','Q','K','A'].indexOf(c.slice(0,-1));
  const durakSuit=c=>c.slice(-1);
  function durakLobby(players,message='Собираем игроков.',variant='throw'){
    return {players:players.map(({seat,name,bot})=>({seat,name,hand:[],out:false,...(bot?{bot:true}:{})})),
      owner:(players.find(q=>!q.bot)||players[0]).seat,phase:'lobby',actor:'',attacker:'',defender:'',taking:false,variant,nextVariant:'',
      stock:[],trump:'',discard:0,pairs:[],limit:0,passed:[],last:'',winners:[],loser:'',draw:false,
      round:0,message};
  }
  function durakPlayer(d,seat){return d.players.find(q=>q.seat===seat)}
  function durakAround(d,seat){
    const i=d.players.findIndex(q=>q.seat===seat);
    return d.players.slice(i+1).concat(d.players.slice(0,i+1));
  }
  function durakNext(d,seat){
    return durakAround(d,seat).find(q=>!q.out).seat;
  }
  function durakSort(d){
    const score=c=>(durakSuit(c)===durakSuit(d.trump)?4:'SHCD'.indexOf(durakSuit(c)))*10+durakRank(c);
    for(const q of d.players)q.hand.sort((a,b)=>score(a)-score(b));
  }
  function durakDefense(d){
    return !d.taking&&d.actor===d.defender?d.pairs.findIndex(pair=>!pair[1]):-1;
  }
  function durakTransfer(d,q){
    // A transfer adds a real card to the attack. After the first cover
    // the defender has committed to this bout, even against later throws.
    if(!q||q.out||d.variant!=='transfer'||d.phase!=='play'||d.actor!==q.seat||
       durakDefense(d)!==0||d.pairs.length>=6||d.pairs.some(pair=>pair[1]))return;
    const to=durakNext(d,q.seat),limit=Math.min(6,durakPlayer(d,to).hand.length);
    if(to===q.seat||d.pairs.length>=limit)return;
    const rank=durakRank(d.pairs[0][0]),cards=[];
    q.hand.forEach((c,i)=>{if(durakRank(c)===rank)cards.push(i)});
    if(cards.length)return {to,limit,cards};
  }
  function durakLegal(d,q){
    if(!q||q.out||d.phase!=='play'||d.actor!==q.seat)return [];
    const defense=q.seat===d.defender,attack=d.pairs[durakDefense(d)]?.[0];
    const allowed=[];
    for(let i=0;i<q.hand.length;i++){
      const c=q.hand[i];
      if(defense){
        if(durakSuit(c)===durakSuit(attack)?durakRank(c)>durakRank(attack):durakSuit(c)===durakSuit(d.trump))
          allowed.push(i);
      }else if(d.pairs.length<d.limit&&(!d.pairs.length||d.pairs.some(pair=>pair.some(v=>v&&durakRank(v)===durakRank(c))))){
        allowed.push(i);
      }
    }
    return allowed;
  }
  function durakWaiters(d){
    return d.players.filter(q=>q.seat!==d.defender&&!q.out&&q.hand.length&&!d.passed.includes(q.seat));
  }
  function durakSend(r,p){
    const d=r.durak;
    if(!d)return send(p,{t:'durak',table:null});
    send(p,{t:'durak',table:durakView(d,p.seat)});
  }
  // Everything one seat may know: its own hand and the public table.
  // People and bots receive exactly this object, nothing more.
  function durakView(d,seat){
    const q=durakPlayer(d,seat),owner=seat===d.owner,actions=[],transfer=durakTransfer(d,q);
    const add=(op,label)=>actions.push({op,label});
    if(!q){
      if(d.phase!=='play'&&d.players.length<6)add('join','Сесть за стол');
    }else{
      if(owner&&d.players.length>1&&d.phase!=='play'){
        if(d.phase==='lobby')add('start','Раздать карты');
        else add('next','Ещё партия');
      }
      if(owner&&d.phase!=='play'){
        if(d.players.length<6)add('bot','Добавить бота');
        if(d.players.some(v=>v.bot))add('unbot','Убрать бота');
      }
      if(d.phase==='play'&&q.seat===d.actor){
        if(q.seat===d.defender)add('take','Взять');
        else if(d.pairs.length)add('pass',durakWaiters(d).length===1&&!d.taking?'Бито':'Пас');
      }
      add('leave','Встать из-за стола');
    }
    return {
      owner:d.owner,phase:d.phase,actor:d.actor,attacker:d.attacker,defender:d.defender,
      variant:d.variant,nextVariant:d.nextVariant,defendIndex:durakDefense(d),
      transfer:transfer?.cards||[],transferTo:transfer?.to||'',
      taking:d.taking,limit:d.limit,round:d.round,rev:d.rev,message:d.message,
      players:d.players.map(v=>({name:v.name,seat:v.seat,count:v.hand.length,out:v.out,...(v.bot?{bot:true}:{})})),
      hand:q?q.hand.slice():[],actions,legal:durakLegal(d,q),
      pairs:d.pairs.map(a=>a.slice()),stock:d.stock.length,trump:d.trump,discard:d.discard,
      winners:d.winners.slice(),loser:d.loser,draw:d.draw
    };
  }
  function durakBroadcast(r){
    if(r.durak)r.durak.rev=r.durakSeq=(r.durakSeq||0)+1;
    for(const p of r.people)durakSend(r,p);
    durakBots(r);
  }
  function durakReset(r){
    if(!r.durak)return;
    r.durak=null;all(r,{t:'durak',table:null});
  }
  function durakLeave(r,p){
    const d=r.durak;
    if(!d||!durakPlayer(d,p.seat))return;
    const rest=d.players.filter(q=>q.seat!==p.seat);
    if(!rest.some(q=>!q.bot))return durakReset(r);
    // Do not recycle a departing hand into the seat of a new arrival, or
    // hand out a victory when someone disconnects. A new deal is explicit.
    r.durak=durakLobby(rest,d.phase==='play'?'Игрок вышел. Раздача отменена.':'Собираем игроков.',d.nextVariant||d.variant);
    durakBroadcast(r);
  }
  function durakLead(d,seat,prefix=''){
    const defender=durakNext(d,seat);
    Object.assign(d,{actor:seat,attacker:seat,first:'',defender,round:d.round+1,
      limit:Math.min(6,durakPlayer(d,defender).hand.length),taking:false,passed:[],last:'',
      message:prefix+'Ходит '+durakPlayer(d,seat).name+'.'});
  }
  function durakDeal(r){
    const draw=require('node:crypto').randomInt;
    const d=r.durak=durakLobby(r.durak.players,undefined,r.durak.variant);
    d.phase='play';
    for(const suit of 'SHCD')for(const face of ['6','7','8','9','10','J','Q','K','A'])d.stock.push(face+suit);
    for(let i=d.stock.length-1;i>0;i--){
      const j=draw(i+1);[d.stock[i],d.stock[j]]=[d.stock[j],d.stock[i]];
    }
    // The face-up card goes last, including in the six-player deal.
    d.trump=d.stock.at(-1);
    let low=9,first=null;
    for(let i=0;i<6;i++)for(const q of d.players){
      const c=d.stock.shift();q.hand.push(c);
      if(durakSuit(c)===durakSuit(d.trump)&&durakRank(c)<low){low=durakRank(c);first=q}
    }
    durakSort(d);
    durakLead(d,(first||d.players[draw(d.players.length)]).seat);
  }
  function durakSettle(r,d){
    const defender=durakPlayer(d,d.defender),cards=d.pairs.flat().filter(Boolean);
    const prefix=d.taking?defender.name+' берёт карты. ':'Бито. ';
    if(d.taking)defender.hand.push(...cards);
    else d.discard+=cards.length;
    d.pairs=[];
    if(d.nextVariant){d.variant=d.nextVariant;d.nextVariant=''}
    // Refill clockwise starting with the original attacker. The defender
    // always draws last. Nobody goes out until all refills are complete.
    const first=d.first||d.attacker;
    const order=[durakPlayer(d,first),...durakAround(d,first).slice(0,-1)];
    for(const q of order.filter(q=>q!==defender).concat(defender)){
      if(!q.out)while(d.stock.length&&q.hand.length<6)q.hand.push(d.stock.shift());
    }
    durakSort(d);
    const earlier=d.players.filter(q=>q.out).map(q=>q.seat);
    for(const q of d.players)q.out=!d.stock.length&&!q.hand.length;
    const active=d.players.filter(q=>!q.out);
    if(active.length<=1){
      d.phase='end';d.draw=!active.length;d.loser=active[0]?.seat||'';
      d.winners=d.draw?earlier:d.players.filter(q=>q.out).map(q=>q.seat);
      d.actor=d.attacker=d.defender='';d.taking=false;d.limit=0;
      d.message=d.draw?'Последние карты ушли в отбой. Ничья.':'Карты остались у '+active[0].name+'. Партия окончена.';
      clubResult(r,'durak',d.winners.slice());
      return;
    }
    const lead=d.taking||defender.out?durakNext(d,defender.seat):defender.seat;
    durakLead(d,lead,prefix);
  }
  function durakOffer(r,d,after){
    // One opportunity per attacker clockwise. A fresh pair opens another
    // circuit for newly revealed ranks. Taking never reopens the defence.
    const waiting=durakWaiters(d);
    if(d.pairs.length>=d.limit||!waiting.length)return durakSettle(r,d);
    const next=durakAround(d,after).find(q=>waiting.includes(q));
    d.actor=next.seat;
    d.message=(d.taking?durakPlayer(d,d.defender).name+' берёт. ':'')+next.name+' может подкинуть.';
  }
  function durak(r,p,m){
    if(!(r.people.has(p)||p.bot&&r.durak&&durakPlayer(r.durak,p.seat)?.bot)||r.play!=='hq'||m?.t!=='durak')return;
    const d=r.durak,seat=p.seat,q=d&&durakPlayer(d,seat);
    if(m.op==='watch')return durakSend(r,p);
    if(m.op==='leave')return durakLeave(r,p);
    // Several guests may sit down against the same lobby snapshot. Only
    // the owner can deal and that decision must use the latest roster.
    if(m.op==='join'){
      if(q)return durakSend(r,p);
      if(d&&(d.phase==='play'||d.players.length>=6))return bad(p,'Дождись следующей раздачи.');
      const people=d?d.players.slice():[];
      people.push({seat,name:p.name});r.durak=durakLobby(people,undefined,d?.variant);
      return durakBroadcast(r);
    }
    if(m.rev!=null&&m.rev!==(d?.rev??0))return durakSend(r,p);
    if(!q)return;
    if(m.op==='bot'||m.op==='unbot'){
      if(d.owner!==seat||d.phase==='play')return;
      const bots=d.players.filter(v=>v.bot);
      if(m.op==='unbot'){
        if(!bots.length)return;
        r.durak=durakLobby(d.players.filter(v=>v!==bots.at(-1)),undefined,d.nextVariant||d.variant);
      }else{
        if(d.players.length>=6)return bad(p,'За столом уже шесть игроков.');
        r.durak=durakLobby([...d.players,botSeat(d.players)],undefined,d.nextVariant||d.variant);
      }
      return durakBroadcast(r);
    }
    if(m.op==='variant'){
      if(d.owner!==seat||!['throw','transfer'].includes(m.variant))return;
      if((d.nextVariant||d.variant)===m.variant)return durakSend(r,p);
      if(d.phase==='play')d.nextVariant=m.variant===d.variant?'':m.variant;
      else d.variant=m.variant;
      return durakBroadcast(r);
    }
    if(m.op==='start'||m.op==='next'){
      if(d.owner!==seat||d.players.length<2||d.phase!==(m.op==='start'?'lobby':'end'))
        return bad(p,'Карты раздаёт хозяин стола. Нужно от двух до шести игроков.');
      durakDeal(r);return durakBroadcast(r);
    }
    if(d.phase!=='play'||d.actor!==seat)return;
    if(m.op==='transfer'){
      const transfer=durakTransfer(d,q);
      if(!transfer?.cards.includes(m.card))return bad(p,'Этой картой нельзя перевести ход.');
      const [c]=q.hand.splice(m.card,1);
      d.first||=d.attacker;
      d.pairs.push([c,null]);d.passed=[];
      d.attacker=d.last=seat;d.defender=d.actor=transfer.to;d.limit=transfer.limit;
      d.message=q.name+' переводит. Отбивается '+durakPlayer(d,d.defender).name+'.';
    }else if(m.op==='take'&&seat===d.defender){
      d.taking=true;d.passed=[];durakOffer(r,d,d.last);
    }else if(m.op==='pass'&&seat!==d.defender&&d.pairs.length){
      d.passed.push(seat);durakOffer(r,d,seat);
    }else if(m.op==='play'&&Number.isInteger(m.card)&&durakLegal(d,q).includes(m.card)){
      const [c]=q.hand.splice(m.card,1);d.passed=[];
      if(seat===d.defender){
        d.pairs[durakDefense(d)][1]=c;
        if(durakDefense(d)<0)durakOffer(r,d,d.last);
        else d.message=q.name+' продолжает отбиваться.';
      }else{
        d.pairs.push([c,null]);d.last=seat;
        if(d.taking)durakOffer(r,d,seat);
        else{d.actor=d.defender;d.message=durakPlayer(d,d.defender).name+' отбивается.'}
      }
    }else return bad(p,'Так сейчас сходить нельзя.');
    durakBroadcast(r);
  }

  // 18.7 · Card bots. A bot reads only durakView() for its own seat (the
  // same packet a person there would get) plus the cards it has seen land on
  // the table. It answers after 0.8–1.5 s through the normal command path.
  function durakBots(r){
    const d=r.durak;
    if(!d)return;
    r.durakMinds??=new Map();
    for(const q of d.players)if(q.bot){
      const mind=r.durakMinds.get(q.seat)||new Set();
      for(const pair of d.pairs)for(const c of pair)if(c)mind.add(c);
      if(d.phase!=='play')mind.clear();
      r.durakMinds.set(q.seat,mind);
    }
    const actor=d.phase==='play'&&durakPlayer(d,d.actor);
    if(!actor?.bot||d.botRev===d.rev)return;
    d.botRev=d.rev;
    const rev=d.rev,wait=botWait();
    const timer=setTimeout(()=>{
      if(r.durak!==d||d.rev!==rev||d.actor!==actor.seat)return;
      const view=durakView(d,actor.seat);
      const move=durakBotChoose(view,actor.seat,r.durakMinds.get(actor.seat),Math.random);
      durak(r,botUser(actor),{t:'durak',...move,rev});
    },wait);
    timer.unref?.();
  }
  function durakBotChoose(v,me,seen=new Set(),random=Math.random){
    const T=durakSuit(v.trump),hand=v.hand,late=v.stock===0;
    const cost=c=>durakRank(c)+(durakSuit(c)===T?10:0);
    const cheapest=list=>list.slice().sort((a,b)=>cost(hand[a])-cost(hand[b]))[0];
    const slip=random()<.1;
    if(v.defender===me){
      if(v.transfer?.length){
        const i=cheapest(v.transfer);
        if(durakSuit(hand[i])!==T||late)return {op:'transfer',card:i};
      }
      if(!v.legal.length)return {op:'take'};
      const i=slip?v.legal[Math.floor(random()*v.legal.length)]:cheapest(v.legal);
      const attack=v.pairs[v.defendIndex]?.[0],c=hand[i];
      // Keep strong trumps for later: take two cheap cards early in the deck.
      if(durakSuit(c)===T&&attack&&durakSuit(attack)!==T&&v.stock>8&&durakRank(c)>=5&&durakRank(attack)<4&&v.pairs.length<=2)
        return {op:'take'};
      return {op:'play',card:i};
    }
    if(!v.legal.length)return {op:'pass'};
    if(!v.pairs.length){
      const same=c=>hand.filter(x=>durakRank(x)===durakRank(c)).length;
      const lead=v.legal.slice().sort((a,b)=>cost(hand[a])-2*same(hand[a])-(cost(hand[b])-2*same(hand[b])))[0];
      return {op:'play',card:slip?v.legal[Math.floor(random()*v.legal.length)]:lead};
    }
    // Card counting: a card with no unseen higher card of its suit can only
    // be beaten by a trump, so it is worth throwing in.
    const higherLeft=c=>{
      let n=0;
      for(let r=durakRank(c)+1;r<9;r++){
        const x=['6','7','8','9','10','J','Q','K','A'][r]+durakSuit(c);
        if(!seen.has(x)&&!hand.includes(x))n++;
      }
      return n;
    };
    const ok=v.legal.filter(i=>{
      const c=hand[i];
      if(durakSuit(c)===T)return late&&durakRank(c)<5;
      return v.taking?durakRank(c)<=4:late||durakRank(c)<=4||!higherLeft(c);
    });
    if(!ok.length)return {op:'pass'};
    return {op:'play',card:cheapest(ok)};
  }
  // END CLUB DURAK
// Texas Hold'em. All stacks are local to this room and discarded on reset.
// Score the best five of seven. Base-15 digits compare category and kickers.
function pokerBest(cards){
  const ranks='23456789TJQKA',count=Array(15).fill(0),suits={S:[],H:[],D:[],C:[]};
  for(const card of cards){
    const v=2+ranks.indexOf(card.slice(0,-1).replace('10','T'));
    count[v]++;suits[card.at(-1)].push(v);
  }
  const high=[14,13,12,11,10,9,8,7,6,5,4,3,2],distinct=high.filter(v=>count[v]);
  function straight(values){
    const set=new Set(values);if(set.has(14))set.add(1);
    for(let v=14;v>=5;v--)if([0,1,2,3,4].every(i=>set.has(v-i)))return v;
    return 0;
  }
  function result(type,values){
    let score=type;
    for(let i=0;i<5;i++)score=score*15+(values[i]||0);
    const combo=['Старшая карта','Пара','Две пары','Тройка','Стрит','Флеш','Фулл-хаус','Каре',
      values[0]===14?'Роял-флеш':'Стрит-флеш'][type];
    return {score,combo};
  }
  const flush=Object.values(suits).find(v=>v.length>=5);
  const sf=flush&&straight(flush);
  if(sf)return result(8,[sf]);
  const four=distinct.find(v=>count[v]===4);
  if(four)return result(7,[four,distinct.find(v=>v!==four)]);
  const three=distinct.find(v=>count[v]>=3);
  const pairs=distinct.filter(v=>count[v]>=2),pair=pairs.find(v=>v!==three);
  if(three&&pair)return result(6,[three,pair]);
  if(flush)return result(5,flush.sort((a,b)=>b-a));
  const run=straight(distinct);
  if(run)return result(4,[run]);
  if(three)return result(3,[three,...distinct.filter(v=>v!==three).slice(0,2)]);
  if(pairs.length>=2)return result(2,[pairs[0],pairs[1],distinct.find(v=>v!==pairs[0]&&v!==pairs[1])]);
  if(pair)return result(1,[pair,...distinct.filter(v=>v!==pair).slice(0,3)]);
  return result(0,distinct);
}
function pokerDeck(){
  const deck=[],{randomInt}=require('node:crypto');
  for(const suit of 'SHDC')for(const rank of [2,3,4,5,6,7,8,9,10,'J','Q','K','A'])deck.push(rank+suit);
  for(let i=51;i>0;i--){
    const j=randomInt(i+1);
    [deck[i],deck[j]]=[deck[j],deck[i]];
  }
  return deck;
}
function pokerRing(t,after){
  const i=t.players.findIndex(x=>x.seat===after)+1;
  return t.players.slice(i).concat(t.players.slice(0,i));
}
function pokerIn(x){return !x.fold&&!x.out}
function pokerPay(x,n){
  const paid=Math.min(x.chips,n);
  x.chips-=paid;x.bet+=paid;x.total+=paid;
}
function pokerOptions(t,x){
  const actions=[],res={actions,toCall:0,minRaise:0,maxRaise:0};
  const add=(op,label)=>actions.push({op,label});
  const live=t.players.filter(v=>v.user);
  if(!x){
    if(t.phase!=='play'&&live.length<6)add('join','Сесть за стол');
    return res;
  }
  if(t.phase!=='play'&&x.seat===t.owner&&live.length>=2){
    const fresh=live.filter(v=>v.chips>0).length<2;
    if(t.phase==='lobby')add('start','Раздать карты');
    else add('next',fresh?'Новая партия':'Следующая раздача');
  }
  if(t.phase!=='play'&&x.seat===t.owner){
    if(live.length<6)add('bot','Добавить бота');
    if(live.some(v=>v.user.bot))add('unbot','Убрать бота');
  }
  if(t.phase==='play'&&x.seat===t.actor){
    const cost=Math.max(0,t.price-x.bet),max=x.chips+x.bet;
    res.toCall=Math.min(x.chips,cost);
    add('fold','Пас');
    add('call',!cost?'Чек':cost>=x.chips?'Олл-ин · '+x.chips:'Колл · '+cost);
    // A short all-in does not reopen raising unless cumulative increases
    // since this player's last action amount to a full raise.
    if(max>t.price&&(x.acted==null||x.acted===0||t.price-x.acted>=t.increment)
        &&t.players.some(v=>v!==x&&pokerIn(v)&&v.chips>0)){
      res.minRaise=Math.min(max,t.price+t.increment);res.maxRaise=max;
      add('raise',res.minRaise===max?'Олл-ин':t.price?'Рейз':'Ставка');
    }
  }
  add('leave','Встать из-за стола');
  return res;
}
function pokerView(r,p){
  if(!r.poker)return send(p,{t:'poker',table:null});
  send(p,{t:'poker',table:pokerTable(r.poker,p)});
}
// One seat's knowledge: its own two cards and the public table. Bots get
// exactly this object; other hands appear only after a showdown.
function pokerTable(t,p){
  const me=t.players.find(x=>x.user===p);
  const table={
    rev:t.rev,owner:t.owner,dealer:t.dealer,actor:t.actor,phase:t.phase,street:t.street,round:t.round,
    board:t.board,hand:me?.cards||[],winners:t.winners,message:t.message,
    pot:t.phase==='end'?t.pot:t.players.reduce((sum,x)=>sum+x.total,0),
    smallBlind:10,bigBlind:20,bet:t.price,
    players:t.players.filter(x=>x.user).map(x=>({
      seat:x.seat,name:x.user.name,bet:x.bet,chips:x.chips,fold:x.fold,out:x.out,
      allIn:t.phase==='play'&&pokerIn(x)&&x.chips===0,
      show:x.combo?x.cards:[],combo:x.combo||'',paid:x.paid,...(x.user.bot?{bot:true}:{})
    })),...pokerOptions(t,me)
  };
  return table;
}
function pokerBroadcast(r){if(r.poker)r.poker.rev=r.pokerSeq=(r.pokerSeq||0)+1;for(const p of r.people)pokerView(r,p);pokerBots(r)}
const POKER_BOTS=['Ася','Гоша','Нил','Роза','Тим','Ваня'];
function pokerBots(r){
  const t=r.poker;
  if(!t||t.phase!=='play')return;
  const x=t.players.find(v=>v.seat===t.actor);
  if(!x?.user?.bot||t.botRev===t.rev)return;
  t.botRev=t.rev;
  const rev=t.rev,timer=setTimeout(()=>{
    if(r.poker!==t||t.rev!==rev||t.actor!==x.seat||!x.user)return;
    const move=pokerBotChoose(pokerTable(t,x.user),Math.random);
    poker(r,x.user,{t:'poker',...move,rev});
  },800+Math.floor(Math.random()*700));
  timer.unref?.();
}
// Hand strength from 0 to 1 using only the bot's two cards and the board.
function pokerStrength(hand,board){
  const v=c=>2+'23456789TJQKA'.indexOf(c.slice(0,-1).replace('10','T'));
  if(!board.length){
    const [a,b]=hand.map(v).sort((x,y)=>y-x),suited=hand[0].slice(-1)===hand[1].slice(-1);
    if(a===b)return Math.min(.95,.5+a/30);
    return Math.min(.8,(a+b)/40+(suited?.06:0)+(a-b<=2?.04:0)+(a===14?.08:0));
  }
  const kind=s=>Math.floor(s/15**5),mine=kind(pokerBest([...board,...hand]).score);
  const table=board.length>=5?kind(pokerBest(board).score):0;
  let n=mine>table?[.2,.52,.7,.8,.86,.9,.94,.97,.99][mine]:.15;
  if(mine===1&&mine>table){
    const top=Math.max(...board.map(v));
    if(hand.some(c=>v(c)===top)||hand[0].slice(0,-1)===hand[1].slice(0,-1)&&v(hand[0])>top)n=.64;
  }
  // Draws: four to a flush with at least one of our cards.
  if(board.length<5){
    const all=[...board,...hand];
    for(const s of 'SHDC')if(all.filter(c=>c.slice(-1)===s).length===4&&hand.some(c=>c.slice(-1)===s))n=Math.max(n,.42);
  }
  return n;
}
function pokerBotChoose(view,random=Math.random){
  const can=op=>view.actions.some(a=>a.op===op);
  const strength=pokerStrength(view.hand,view.board),toCall=view.toCall||0;
  const odds=toCall/(view.pot+toCall||1);
  const sized=f=>Math.max(view.minRaise,Math.min(view.maxRaise,Math.round((view.bet+view.pot*f)/10)*10));
  if(can('raise')){
    if(strength>.78&&random()<.75)return {op:'raise',amount:sized(.6)};
    // An occasional bluff when nobody has bet yet.
    if(!toCall&&view.board.length&&random()<.08)return {op:'raise',amount:sized(.5)};
    if(strength>.6&&!toCall&&random()<.4)return {op:'raise',amount:sized(.4)};
  }
  if(!toCall)return {op:'call'};
  if(strength>=odds+.12||random()<.05)return {op:'call'};
  return {op:'fold'};
}
function pokerEnd(r,t){
  if(t.phase!=='play')return;
  t.actor='';t.phase='end';t.pot=0;
  const live=pokerRing(t,t.dealer).filter(pokerIn);
  if(live.length>1){
    t.street='showdown';
    for(const x of live)Object.assign(x,pokerBest([...t.board,...x.cards]));
  }
  // Cut pots at each contribution level. Folded money stays in the pot.
  // Odd chips go clockwise, starting left of the dealer.
  let prev=0;
  const levels=[...new Set(t.players.map(x=>x.total))].sort((a,b)=>a-b);
  for(const level of levels){
    const contributors=t.players.filter(x=>x.total>=level);
    const chips=(level-prev)*contributors.length;prev=level;
    if(!chips)continue;
    if(contributors.length===1){contributors[0].chips+=chips;continue}
    let eligible=live.filter(x=>x.total>=level);
    if(!eligible.length)eligible=live;
    const high=Math.max(...eligible.map(x=>x.score));
    const winners=eligible.filter(x=>x.score===high);
    t.pot+=chips;
    winners.forEach((x,i)=>{
      const n=Math.floor(chips/winners.length)+Number(i<chips%winners.length);
      x.chips+=n;x.paid+=n;
    });
  }
  const won=live.filter(x=>x.paid>0);
  t.winners=won.map(x=>x.seat);
  t.message=won.map(x=>x.user.name+' +'+x.paid+(x.combo?' · '+x.combo:' · все остальные спасовали')).join(' / ');
  t.deck=[];t.price=0;
  if(!t.players.some(x=>x.seat===t.dealer&&x.user))
    t.dealer=pokerRing(t,t.dealer).filter(x=>x.user).at(-1)?.seat||'';
  t.players=t.players.filter(x=>x.user);
  for(const x of t.players)x.bet=0;
  if(t.winners.length)clubResult(r,'poker',t.winners.slice());
}
function pokerTurn(r,t,after){
  for(;;){
    const live=t.players.filter(pokerIn);
    if(live.length<=1)return pokerEnd(r,t);
    const movable=live.filter(x=>x.chips>0);
    if(movable.length===1)t.price=Math.max(...live.map(x=>x.bet));
    const actor=pokerRing(t,after).find(x=>pokerIn(x)&&x.chips>0&&
      (x.bet<t.price||x.acted==null&&movable.length>1));
    if(actor){t.actor=actor.seat;return}
    if(t.board.length===5)return pokerEnd(r,t);
    t.deck.pop(); // burn before each community street
    const n=t.board.length?1:3;
    for(let i=0;i<n;i++)t.board.push(t.deck.pop());
    t.street=t.board.length===3?'flop':t.board.length===4?'turn':'river';
    t.message={flop:'Флоп',turn:'Тёрн',river:'Ривер'}[t.street];
    for(const x of t.players){x.bet=0;x.acted=null}
    after=t.dealer;t.price=0;t.increment=20;
  }
}
function pokerDeal(r,t){
  if(t.players.filter(x=>x.chips>0).length<2)for(const x of t.players)x.chips=1000;
  const old=t.dealer;
  Object.assign(t,{phase:'play',street:'preflop',price:20,increment:20,deck:pokerDeck(),board:[],
    winners:[],round:t.round+1,message:'Блайнды 10 / 20'});
  for(const x of t.players)Object.assign(x,{total:0,bet:0,acted:null,out:!x.chips,fold:false,cards:[],paid:0,score:0,combo:''});
  const dealer=pokerRing(t,old).find(pokerIn);
  t.dealer=dealer.seat;
  const circle=pokerRing(t,t.dealer).filter(pokerIn);
  for(let i=0;i<2;i++)for(const x of circle)x.cards.push(t.deck.pop());
  const small=circle.length===2?dealer:circle[0],big=circle.length===2?circle[0]:circle[1];
  pokerPay(small,10);pokerPay(big,20);
  pokerTurn(r,t,big.seat);
}
function pokerReset(r){
  if(!r.poker)return;
  r.poker=null;pokerBroadcast(r);
}
function pokerLeave(r,p){
  const t=r.poker,x=t?.players.find(v=>v.user===p);
  if(!x)return;
  x.user=null;x.fold=x.out=true;
  const other=pokerRing(t,x.seat).find(v=>v.user&&!v.user.bot);
  if(!other)return pokerReset(r);
  if(t.owner===x.seat)t.owner=other.seat;
  if(t.phase==='play'){
    const actor=t.players.find(v=>v.seat===t.actor);
    if(actor===x||!actor?.chips||!pokerIn(actor)||t.players.filter(pokerIn).length<=1)
      pokerTurn(r,t,x.seat);
    else if(t.players.filter(v=>pokerIn(v)&&v.chips>0).length<=1)
      pokerTurn(r,t,x.seat);
  }else{
    if(t.dealer===x.seat)t.dealer=pokerRing(t,x.seat).filter(v=>v.user).at(-1).seat;
    t.players=t.players.filter(v=>v.user);
    if(t.phase==='lobby'&&t.players.length<2)t.message='Ожидаем игроков';
    t.winners=t.winners.filter(seat=>seat!==x.seat);
  }
  pokerBroadcast(r);
}
function poker(r,p,m){
  if(r.play!=='hq'||!(r.people.has(p)||p.bot&&r.poker?.players.some(x=>x.user===p)))return;
  if(m.op==='watch')return pokerView(r,p);
  if(m.op==='leave')return pokerLeave(r,p);
  // Other seats joining the lobby must not invalidate a concurrent join.
  if(m.op!=='join'&&m.rev!=null&&m.rev!==(r.poker?.rev??0))return pokerView(r,p);
  let t=r.poker;
  if(m.op==='join'){
    if(!t)t=r.poker={owner:p.seat,phase:'lobby',players:[],round:0,dealer:'',actor:'',price:0,board:[],street:'',winners:[],message:'Ожидаем игроков'};
    if(t.phase==='play')return bad(p,'Дождись конца раздачи.');
    if(t.players.some(x=>x.user===p)||t.players.length>=6)return pokerView(r,p);
    t.players.push({user:p,seat:p.seat,chips:1000,total:0,bet:0,paid:0,fold:false,out:false,cards:[]});
    if(t.phase==='lobby'&&t.players.length>=2)t.message='Можно раздавать карты';
    return pokerBroadcast(r);
  }
  const x=t?.players.find(v=>v.user===p);
  if(!x||!pokerOptions(t,x).actions.some(a=>a.op===m.op))return;
  if(m.op==='bot'){
    let k=1;while(t.players.some(v=>v.seat==='B'+k))k++;
    const user={seat:'B'+k,name:'Бот '+POKER_BOTS[k-1],bot:true,ws:{readyState:3}};
    t.players.push({user,seat:user.seat,chips:1000,total:0,bet:0,paid:0,fold:false,out:false,cards:[]});
    if(t.phase==='lobby')t.message='Можно раздавать карты';
  }else if(m.op==='unbot'){
    const bot=t.players.findLast(v=>v.user?.bot);
    if(t.dealer===bot.seat)t.dealer=pokerRing(t,bot.seat).filter(v=>v.user&&v!==bot).at(-1)?.seat||'';
    t.players=t.players.filter(v=>v!==bot);
    if(t.phase==='lobby'&&t.players.length<2)t.message='Ожидаем игроков';
  }else if(m.op==='start'||m.op==='next')pokerDeal(r,t);
  else{
    if(m.op==='fold'){
      x.fold=true;t.message=p.name+' · пас';
    }else if(m.op==='call'){
      const cost=t.price-x.bet;
      pokerPay(x,cost);x.acted=t.price;
      t.message=p.name+(!cost?' · чек':!x.chips?' · олл-ин':' · колл');
    }else if(m.op==='raise'){
      const {minRaise,maxRaise}=pokerOptions(t,x);
      if(!Number.isSafeInteger(m.amount)||m.amount<minRaise||m.amount>maxRaise)return bad(p,'Проверь размер ставки.');
      t.increment=Math.max(t.increment,m.amount-t.price);t.price=m.amount;
      pokerPay(x,t.price-x.bet);x.acted=t.price;
      t.message=p.name+(!x.chips?' · олл-ин до ':' · рейз до ')+t.price;
    }else return;
    pokerTurn(r,t,x.seat);
  }
  pokerBroadcast(r);
}
// End of club poker module.

// Shared stereo. Audio remains in memory for the current DJ and room only.
// One validated MP3, fixed 36 KiB blocks to stay under the 64 KiB WS limit.
const radioChunk=36864,radioMax=8*1024*1024;
let radioBytes=0;
function radioState(r,p,echo){
  const d=r.radio;
  const m={t:'radio',op:'state',room:r.code,at:Date.now(),
    song:d?{id:d.id,key:d.key,title:d.title,seat:d.dj.seat,by:d.dj.name,size:d.size,start:d.start}:null};
  if(p){if(Number.isFinite(echo))m.echo=echo;send(p,m)}
  else all(r,m);
}
function radioReset(r,silent=false){
  const d=r.radio;if(!d)return;
  clearTimeout(d.timer);radioBytes-=d.size;
  d.file=null;r.radio=null;
  if(!silent)radioState(r);
}
function radioLeave(r,p){
  if(r.owner===p||r.radio?.dj===p)radioReset(r);
}
function radioMessage(r,p,m){
  if(!p.club||!r.people.has(p)||!['hq','lobby'].includes(r.play)||m.room!==r.code)return;
  const d=r.radio,now=Date.now();
  if(m.op==='watch')return radioState(r,p,m.echo);
  if(m.op==='play'||m.op==='stop'){
    if(r.play==='hq'&&(r.map!=='town'||!p.pos||p.pos.h>2||Math.hypot(p.pos.x-6.39,p.pos.z-2.554)>3.05))
      return bad(p,'Подойди к колонке слева от доски.');
    if(d&&d.dj!==p&&r.owner!==p)return bad(p,'Сменить трек может диджей или хозяин группы.');
    if(m.op==='stop'){if(d?.id===m.id)radioReset(r);return}
    if(now-(p.radioChange||0)<1000)return bad(p,'Подожди секунду перед сменой трека.');
    const file=m.key==='file',size=file?m.size:0;
    if(!file&&!['mist','alarm'].includes(m.key))return;
    if(file&&(!Number.isInteger(size)||size<128||size>radioMax||!Number.isInteger(m.ticket)))return bad(p,'Выбери MP3 до 8 МБ.');
    if(radioBytes+size-(d?.size||0)>8*radioMax)return bad(p,'Музыкальный сервер занят. Попробуй встроенный трек.');
    p.radioChange=now;radioReset(r,true);
    const song=r.radio={id:hex(8),key:m.key,dj:p,start:file?0:now+650,
      title:file?(clean(m.title,64)||'Свой трек'):m.key==='mist'?'EsDeeKid — Mist':'Boys Noize — Alarm',
      size,offset:0,file:file?Buffer.alloc(size):null};
    radioBytes+=size;
    if(file){
      song.timer=setTimeout(()=>{if(r.radio===song){radioReset(r);bad(p,'Не удалось передать трек. Попробуй ещё раз.')}},180000);
      song.timer.unref();
      send(p,{t:'radio',op:'ready',room:r.code,id:song.id,ticket:m.ticket});
    }
    return radioState(r);
  }
  if(!d||!d.file||m.id!==d.id)return;
  const offset=m.offset;
  if(!Number.isInteger(offset)||offset<0||offset>=d.size||offset%radioChunk)return;
  const end=Math.min(d.size,offset+radioChunk);
  if(m.op==='put'&&p===d.dj&&!d.start){
    if(offset===d.offset){
      if(typeof m.data!=='string'||m.data.length!==4*Math.ceil((end-offset)/3)||!/^[A-Za-z0-9+/]+={0,2}$/.test(m.data))return;
      const buf=Buffer.from(m.data,'base64');
      if(buf.length!==end-offset)return;
      if(!offset&&buf.toString('ascii',0,3)!=='ID3'&&!(buf[0]===255&&(buf[1]&230)===226)){
        radioReset(r);return bad(p,'Не удалось распознать MP3.');
      }
      buf.copy(d.file,offset);d.offset=end;
      if(end===d.size){
        clearTimeout(d.timer);d.start=now+1150;
        return radioState(r);
      }
    }
    send(p,{t:'radio',op:'ack',room:r.code,id:d.id,offset:d.offset});
  }else if(m.op==='get'&&end<=d.offset){
    // One requested block per message. Never broadcast audio to another room.
    if(now-(p.radioRead||0)<12)return;
    p.radioRead=now;
    send(p,{t:'radio',op:'chunk',room:r.code,id:d.id,offset,data:d.file.toString('base64',offset,end)});
  }
}

  // HQ sparring. Only server-confirmed contacts can unlock an invitation.
  // Both the short hit histories and the match belong to one room and
  // reference live connections. Reusing a seat never transfers consent.
  const duelMoves={
    quick:{reach:1.9,points:9,delay:390},
    heavy:{reach:2.05,points:19,delay:940},
    kick:{reach:2.5,points:13,delay:790},
    low:{reach:2.12,points:8,delay:620},
    upper:{reach:1.72,points:22,delay:1100},
    // 18.7: a short-range clinch. It cannot be blocked but hits lightly.
    grab:{reach:1.5,points:4,delay:650,unblockable:true},
    block:{delay:980}
  };
  // 18.7 · Three combos for every fighter, in the spirit of army hand-to-hand
  // drills: each needs the previous moves to land within 1.2 s of each other.
  const duelCombos=[
    {id:'series',name:'Серия',moves:['quick','quick','heavy'],bonus:10},
    {id:'sweep',name:'Подсечка и добивание',moves:['low','upper'],bonus:12},
    {id:'throw',name:'Захват и бросок',moves:['grab','heavy'],bonus:16}
  ];
  function duelCombo(chain){
    for(const c of duelCombos){
      const tail=chain.slice(-c.moves.length);
      if(tail.length===c.moves.length&&tail.every((e,i)=>e.move===c.moves[i]&&e.landed))return c;
    }
    return null;
  }
  const duelMember=(r,p)=>r.duel?.a===p||r.duel?.b===p;
  const duelling=(r,p)=>!!r.duel?.start&&duelMember(r,p);
  // Lag compensation. A player sees others slightly in the past: the pose
  // travels to the server, then to the viewer, then waits in a short
  // playback buffer. Hits are judged against the target's recent poses, so a
  // swing that connected on the attacker's screen also counts here. The
  // window is short and the reach unchanged, so a target cannot be hit from
  // where it never was.
  const LAG_WINDOW=400;
  function trace(q){
    const now=Date.now(),t=q.trail??=[];
    t.push({at:now,...q.pos});
    while(t.length>48||t.length&&now-t[0].at>LAG_WINDOW)t.shift();
  }
  function pastPoses(q){
    if(!q?.pos)return [];
    const now=Date.now(),old=(q.trail||[]).filter(v=>now-v.at<=LAG_WINDOW).reverse();
    return [q.pos,...old];
  }
  const seenAt=(q,test)=>pastPoses(q).find(test)||null;
  function duelReason(r,a,b,range){
    if(r.play!=='hq'||r.hiding&&r.hiding.phase!=='end')return 'mode';
    if(!a||!b||a===b||a.home!==r||b.home!==r||!a.club||!b.club||a.outside||b.outside)return 'leave';
    for(const p of [a,b]){
      // Finished tables retain the roster for rematches. In poker a player
      // who left can also remain in the pot, detached from the live seat.
      if(r.spots[p.seat]||Object.values(r.locks).includes(p.seat)||
        ['chess','poker','durak'].some(k=>r[k]&&r[k].phase!=='end'&&
          r[k].players.some(v=>k==='poker'?v.user===p:v.seat===p.seat)))return 'busy';
    }
    if(!a.pos||!b.pos||Math.abs(a.pos.h-b.pos.h)>=1.45||
       Math.hypot(a.pos.x-b.pos.x,a.pos.z-b.pos.z)>range)return 'distance';
    return '';
  }
  function duelContact(r,a,b){
    // The hit itself was already judged against the target's recent poses.
    if(r.duel||duelReason(r,a,b,4))return;
    const now=Date.now();
    r.contacts??=new Map();
    if(!r.contacts.has(a))r.contacts.set(a,new Map());
    const targets=r.contacts.get(a),log=targets.get(b)||{hits:[],expires:0};
    if(log.expires>now)return;
    log.hits=log.hits.filter(t=>now-t<=20000);
    log.hits.push(now);targets.set(b,log);
    if(log.hits.length<3)return;
    log.hits=[];log.expires=now+20000;
    send(a,{t:'duel',op:'offer',to:b.seat,name:b.name,left:20});
  }
  function duelIdentity(d){
    return {t:'duel',from:d.a.seat,to:d.b.seat,fromName:d.a.name,toName:d.b.name};
  }
  function duelPacket(d,op,extra){
    const now=Date.now(),hp={},block={},cool={};
    for(const id of [d.a.seat,d.b.seat]){
      const f=d.stats[id];hp[id]=f.hp;
      block[id]=Math.max(0,f.guard-now)/1000;cool[id]=Math.max(0,f.ready-now)/1000;
    }
    return {...duelIdentity(d),op,hp,block,cool,count:Math.max(0,Math.ceil((d.start-now)/1000)),
      left:Math.max(0,Math.min(60,Math.ceil((d.until-now)/1000))),...extra};
  }
  function duelFinish(r,reason){
    const d=r.duel;if(!d)return;
    clearTimeout(d.timer);r.duel=null;
    const info={decline:'Приглашение отклонено.',cancel:'Дуэль отменена.',expired:'Время приглашения истекло.',
      leave:'Участник вышел.',mode:'Группа сменила режим.',busy:'Участник занят.',distance:'Слишком далеко друг от друга.'};
    if(!d.start){
      const packet={...duelIdentity(d),op:'cancel',reason,message:info[reason]};
      for(const q of [d.a,d.b])if(q.home===r)send(q,packet);
      return;
    }
    let winner='',message=info[reason];
    if(reason==='ko'||reason==='time'){
      const diff=d.stats[d.a.seat].hp-d.stats[d.b.seat].hp;
      const best=diff>0?d.a:diff<0?d.b:null;
      winner=best?.seat||'';
      message=(reason==='ko'?'Нокаут! ':'Время вышло. ')+(best?'Победа · '+best.name:'Ничья!');
    }
    all(r,duelPacket(d,'end',{winner,reason,message}));
  }
  function duelCheck(r){
    const d=r.duel;if(!d)return false;
    const reason=Date.now()>=d.until?(d.start?'time':'expired'):duelReason(r,d.a,d.b,d.start?10:4);
    if(reason){duelFinish(r,reason);return false}
    return true;
  }
  function duelTimer(r,d){
    const delay=Math.max(1,d.until-Date.now());
    d.timer=setTimeout(()=>{
      if(r.duel!==d||!duelCheck(r))return;
      if(d.start)all(r,duelPacket(d,'state'));
      duelTimer(r,d);
    },d.start?(delay-1)%1000+1:delay);
    d.timer.unref();
  }
  function duelRequest(r,p,m){
    if(!p.club||r.play!=='hq')return;
    const now=Date.now();
    if(m.op==='invite'){
      if(r.duel)return bad(p,'В группе уже предложена дуэль.');
      const b=[...r.people].find(q=>q.seat===m.to);
      if(!(r.contacts?.get(p)?.get(b)?.expires>now))return bad(p,'Сначала нужно три попадания по одному игроку.');
      if(duelReason(r,p,b,4))return bad(p,'Встаньте рядом на одном этаже и выйдите из других игр.');
      r.contacts.clear();
      const d=r.duel={a:p,b,until:now+12000};
      const packet={...duelIdentity(d),op:'invite',left:12};
      send(p,packet);send(b,packet);duelTimer(r,d);return;
    }
    if(!duelMember(r,p)||!duelCheck(r))return;
    const d=r.duel;
    if(m.op==='cancel'&&(p===d.a||d.start))return duelFinish(r,'cancel');
    if(!d.start){
      if(p!==d.b)return;
      if(m.op==='decline')return duelFinish(r,'decline');
      if(m.op!=='accept')return;
      clearTimeout(d.timer);
      d.start=now+3000;d.until=d.start+60000;d.stats={};
      for(const q of [d.a,d.b])d.stats[q.seat]={hp:100,guard:0,ready:0};
      all(r,duelPacket(d,'start'));duelTimer(r,d);return;
    }
    if(m.op!=='act'||now<d.start||typeof m.move!=='string'||!Object.hasOwn(duelMoves,m.move))return;
    const other=p===d.a?d.b:d.a,seat=p.seat,to=other.seat;
    const actor=d.stats[seat],defender=d.stats[to],move=duelMoves[m.move];
    if(now<actor.ready)return;
    actor.ready=now+move.delay;
    const hit={seat,to,move:m.move,damage:0,blocked:false,miss:false};
    actor.chain=(actor.chain||[]).filter(e=>now-e.at<=1200);
    if(m.move==='block'){actor.guard=now+760;actor.chain=[]}
    else{
      const lands=v=>{
        const dx=v.x-p.pos.x,dz=v.z-p.pos.z,distance=Math.hypot(dx,dz);
        return distance<=move.reach&&-Math.sin(p.pos.yaw)*dx-Math.cos(p.pos.yaw)*dz>=distance*.35;
      };
      hit.miss=!p.pos||!seenAt(other,lands);
      if(!hit.miss){
        // A swept fighter is down for a moment and cannot guard.
        hit.blocked=now<defender.guard&&m.move!=='low'&&!move.unblockable&&!(now<(defender.down||0));
        let points=hit.blocked?Math.floor(move.points*.15):move.points;
        // Swept or held in a clinch, the defender cannot guard for a moment.
        if(m.move==='low'||m.move==='grab')defender.down=now+900;
        actor.chain.push({move:m.move,at:now,landed:!hit.blocked});
        const combo=!hit.blocked&&duelCombo(actor.chain);
        if(combo){points+=combo.bonus;hit.combo=combo.name;hit.comboId=combo.id;actor.chain=[]}
        hit.damage=Math.min(defender.hp,points);
        defender.hp-=hit.damage;
      }else actor.chain=[];
    }
    all(r,duelPacket(d,'state',{hit}));
    if(!defender.hp)duelFinish(r,'ko');
  }
  const checklist=a=>Array.isArray(a)?a.slice(0,8).map(s=>({text:clean(s?.text,80),done:s?.done===true})).filter(q=>q.text):[];
  // Anchor the 90-minute phases to this party's first visit to HQ.
  const dark=r=>r.firstDawn!=null&&Math.floor(Math.max(0,Date.now()-r.firstDawn)/5400000)%2===1;
  function clubData(r){
    return {hiding:clubHideView(r),play:r.play,choice:r.choice,map:r.map,layout:r.layout,night:dark(r),spots:r.spots,locks:r.locks};
  }
  function roomStage(r,play){
    duelFinish(r,'mode');r.contacts?.clear();
    if(play==='hq')r.firstDawn??=Date.now();
    if(play!=='hq'&&play!=='lobby'){radioReset(r);clearOffers(r)}
    if(play==='lobby'&&r.choice==='hq')r.map='town';
    clubHideReset(r);durakReset(r);pokerReset(r);chessReset(r);
    clearTimeout(r.sunrise);r.sunrise=null;
    r.play=play;r.spots={};r.locks={};r.night=dark(r);r.dispatched=false;
    for(const q of r.people){q.pos=null;q.trail=[]}
    all(r,{t:'stage',club:clubData(r)});
    availabilityChanged(...r.people);
  }
  function occupied(r){all(r,{t:'placeState',layout:r.layout,spots:r.spots,locks:r.locks});sleep(r)}
  const asleep=r=>r.people.size&&dark(r)&&[...r.people].every(q=>clubLocation(r.spots[q.seat],r.layout)?.kind==='bed');
  function sleep(r){
    if(!asleep(r)){clearTimeout(r.sunrise);r.sunrise=null;return}
    if(r.sunrise)return;
    r.sunrise=setTimeout(()=>{
      r.sunrise=null;if(!asleep(r))return;
      r.firstDawn=Date.now();r.night=false;r.spots={};
      all(r,{t:'period',night:false,wake:true});occupied(r);
    },1800);
    r.sunrise.unref();
  }
  const daylight=setInterval(()=>{
    for(const r of houses.values())if(r.play==='hq'&&dark(r)!==r.night){
      r.night=dark(r);all(r,{t:'period',night:r.night});sleep(r);
    }
  },2500);
  daylight.unref();wss.on('close',()=>clearInterval(daylight));
  function release(r,p){
    if(r.owner===p||duelMember(r,p))duelFinish(r,'leave');
    r.contacts?.delete(p);
    if(r.contacts)for(const targets of r.contacts.values())targets.delete(p);
    radioLeave(r,p);clubHideExit(r,p);durakLeave(r,p);pokerLeave(r,p);chessLeave(r,p);monsterLeave(r,p.seat);
    if(r.owner===p){clearTimeout(r.sunrise);return}
    let changed=false;
    if(r.spots[p.seat]){delete r.spots[p.seat];changed=true}
    for(const id in r.locks)if(r.locks[id]===p.seat){delete r.locks[id];changed=true}
    if(changed)occupied(r);else sleep(r);
  }
  function clubMessage(p,m){
    const r=p.home,host=p===r.owner,seat=p.seat;
    const fail=text=>bad(p,text);
    if(m.t==='choose'){
      if(!host||r.play!=='lobby'||!['hq','chase','spy','story'].includes(m.mode))return;
      r.choice=m.mode;r.map=['spy','chase'].includes(m.mode)&&['town','maze','market','dust'].includes(m.map)?m.map:'town';
      return all(r,{t:'choice',choice:r.choice,map:r.map});
    }
    if(m.t==='launch'&&host&&r.play==='lobby'){
      // A player who has started another game cannot be pulled out of
      // it by a launch. Return only those absent seats to personal lobbies.
      for(const q of [...r.people])if(q.outside&&q!==p){leave(q);own(q)}
      if(r.choice==='story'&&r.people.size>2)return fail('Сюжет рассчитан на одного или двоих.');
      return roomStage(r,r.choice);
    }
    if(m.t==='back'&&host&&r.play!=='lobby')return roomStage(r,'lobby');
    if(r.play!=='hq'){
      if(host&&m.t==='dispatch'&&r.play!=='lobby'&&!r.dispatched&&typeof m.code==='string'&&/^\d{4}$/.test(m.code)){
        r.dispatched=true;all(r,{t:'dispatch',code:m.code},p);
      }
      return;
    }
    if(m.t==='travel'){
      if(!host||!['town','dust','market','maze'].includes(m.map)||m.map===r.map)return;
      if(r.hiding&&r.hiding.phase!=='end')return fail('Сначала закончи прятки.');
      if(['poker','durak','chess'].some(k=>r[k]?.phase==='play'))return fail('Сначала закончите партию за столом.');
      if(r.monster&&r.monster.phase!=='end')monsterReset(r);
      if(Object.keys(r.locks).length)return fail('Поставьте столы перед переходом.');
      duelFinish(r,'mode');r.contacts?.clear();
      clearTimeout(r.sunrise);r.sunrise=null;
      r.spots={};r.map=m.map;
      for(const q of r.people){q.pos=null;q.trail=[]}
      all(r,{t:'travel',club:clubData(r)});return;
    }
    if(r.map!=='town'&&!['hiding','bonk','kick','sit','rise','poker','chess','durak','draw','getSketch'].includes(m.t))return;
    if(m.t==='hiding'){
      clubHide(r,p,m);
      if(r.hiding&&r.hiding.phase!=='end'){duelFinish(r,'mode');r.contacts?.clear()}
      return;
    }
    if(m.t==='monster')return monsterMessage(r,p,m);
    if(m.t==='poker')return poker(r,p,m);
    if(m.t==='durak')return durak(r,p,m);
    if(m.t==='chess')return chess(r,p,m);
    const near=(v,n)=>p.pos&&v&&Math.abs(p.pos.h-(v.h??v.y))<1.45&&Math.hypot(v.x-p.pos.x,v.z-p.pos.z)<n;
    const held=Object.keys(r.locks).find(x=>r.locks[x]===seat);
    if(m.t==='getSketch')return send(p,{t:'sketch',strokes:r.lines});
    if(m.t==='draw'){
      if(m.op==='ink'){
        const pts=m.pts;
        if(!Array.isArray(pts)||pts.length<2||pts.length>200||pts.length%2||!pts.every(x=>Number.isInteger(x)&&x>=0&&x<=1000)||
           ![0,1,2,3,4,5].includes(m.ink)||![1,2,3].includes(m.size))return;
        r.lines.push({seat,ink:m.ink,size:m.size,pts});if(r.lines.length>80)r.lines.shift();
      }else if(m.op==='undo'){
        const i=r.lines.findLastIndex(q=>q.seat===seat);if(i<0)return;r.lines.splice(i,1);
      }else if(m.op==='clear')r.lines=r.lines.filter(q=>q.seat!==seat);
      else return;
      all(r,{t:'sketch',strokes:r.lines});return;
    }
    if(m.t==='kick'){
      const now=Date.now();
      if(!p.pos||r.spots[seat]||held||now-(p.tap||0)<580)return;
      p.tap=now;
      // Always show a legitimate swing. Classify contact from the current
      // poses, never from client-supplied flags or impulse vectors.
      const target=[...r.people].find(q=>q.seat===m.to&&q!==p);
      const move={t:'kick',seat,to:'',rear:false,dx:0,dz:0};
      const chase=memoryTarget(r,p,target);
      const reach=v=>{
        if(!near(v,2))return false;
        const dx=v.x-p.pos.x,dz=v.z-p.pos.z,d=Math.hypot(dx,dz);
        return d>=.25&&-Math.sin(p.pos.yaw)*dx-Math.cos(p.pos.yaw)*dz>=.65*d;
      };
      const seen=target&&seenAt(target,reach);
      if(seen&&!duelling(r,target)&&(chase||!r.hiding?.props?.[target.seat])&&!r.spots[target.seat]&&now-(target.kicked||0)>=1700){
        const dx=seen.x-p.pos.x,dz=seen.z-p.pos.z,d=Math.hypot(dx,dz);
        target.kicked=now;
        move.to=target.seat;move.dx=dx/d;move.dz=dz/d;
        move.rear=-Math.sin(seen.body)*dx-Math.cos(seen.body)*dz>=.53*d;
      }
      all(r,move);
      if(move.to){
        if(chase)memoryFind(r,move.to,true);
        else duelContact(r,p,target);
      }
      return;
    }
    if(m.t==='bonk'){
      if(held||r.spots[seat]||Date.now()-(p.tap||0)<450)return;
      const target=[...r.people].find(v=>v.seat===m.to&&v!==p);
      if(m.to&&!seenAt(target,v=>near(v,2.35)))return;
      const chase=memoryTarget(r,p,target);
      const contact=target&&!duelling(r,target)&&(chase||!r.hiding?.props?.[target.seat])?target.seat:'';
      p.tap=Date.now();
      all(r,{t:'bonk',seat,to:contact,left:!!m.left,dx:-Math.sin(p.pos?.yaw||0),dz:-Math.cos(p.pos?.yaw||0)});
      if(contact){
        if(chase)memoryFind(r,contact,true);
        else duelContact(r,p,target);
      }
      return;
    }
    if(m.t==='rise'&&r.spots[seat]){delete r.spots[seat];return occupied(r)}
    if(m.t==='drop'&&held){delete r.locks[held];return occupied(r)}
    if(m.t==='place'&&held){
      if(m.pose?.id!==held||!near(m.pose,3.7))return fail('Подойди поближе.');
      const poses=clubPlacement(m.pose,r.layout,[...r.people].filter(q=>q!==p&&q.pos).map(q=>q.pos));
      if(!poses)return fail('Не хватает места. Переставь чуть дальше.');
      r.owner.layout=r.layout=poses;delete r.locks[held];return occupied(r);
    }
    if(m.t!=='sit'&&m.t!=='carry'||held||r.spots[seat]||typeof m.id!=='string')return;
    const spot=whyChairs(r.map).find(c=>c.id===m.id)||(r.map==='town'&&clubLocation(m.id,r.layout));
    if(!spot||!near(spot,2.85))return fail('Подойди к месту поближе.');
    if(Object.values(r.spots).includes(m.id)||r.locks[m.id])return fail('Здесь уже занято.');
    if(m.t==='sit')r.spots[seat]=m.id;
    else if(r.layout.some(q=>q.id===m.id))r.locks[m.id]=seat;
    else return;
    occupied(r);
  }


  function enter(p,r){
    p.pos=null;p.trail=[];

    if(p.club){
      const busy=new Set([...r.people].map(x=>x.look));
      p.look=busy.has(p.pref)?[0,1,2,3,4,5].find(i=>!busy.has(i)):p.pref;
    }
    r.people.add(p);p.home=r;
    if(r.owner!==p){
      for(const id of p.friends){
        const host=online.get(id);
        if(host&&host.home?.owner===host)revokeOffer(host.home,p.id);
      }
    }
    if(r.people.size>1)availabilityChanged(r.owner,p);
    p.seat=['H','G1','G2','G3','G4','G5'].find(k=>![...r.people].some(q=>q!==p&&q.seat===k));
    send(p,{t:'home',code:r.code,owner:r.owner.id,seat:p.seat,board:r.board,pairs:r.pairs,...(p.club?{club:clubData(r)}:{})});
    roster(r);
    if(r.open)openChanged();
    if(r.duel?.start)send(p,duelPacket(r.duel,'state'));
  }
  function own(p){
    let code;do{code=hex(4)}while(houses.has(code));
    const r={code,owner:p,people:new Set(),board:p.board,pairs:null,play:p.club?"lobby":"hq",choice:"hq",map:"town",lines:[],layout:p.layout,spots:{},locks:{}};
    r.night=dark(r);houses.set(code,r);enter(p,r);
  }
  function leave(p){
    const r=p.home;if(!r)return;
    if(r.open)openChanged();
    r.people.delete(p);p.home=null;
    availabilityChanged(p,...r.people);
    release(r,p);
    for(const line of r.lines)if(line.seat===p.seat)line.seat='';
    if(r.owner===p){
      clearOffers(r);houses.delete(r.code);
      for(const guest of r.people){
        guest.home=null;
        bad(guest,'Хозяин вышел. Ты снова в своём доме.');own(guest);
      }
      r.people.clear();
    }else roster(r);
  }
  function availability(p){
    const r=p.home;
    if(p.outside||r&&!['lobby','hq'].includes(r.play))return 'match';
    if(r?.people.size>1)return 'party';
    return r?.play==='hq'?'hq':'lobby';
  }
  // Moving between groups changes the host's availability as well as the
  // guest's. Coalesce notifications before reading final membership.
  const changedContacts=new Set();
  // Open houses: an owner may list the house for every signed-in player.
  // Only the owner's name, the room code and the head count are shown.
  let openQueued=false;
  function openList(){
    const list=[];
    for(const r of houses.values()){
      if(!r.open||r.owner.home!==r||r.owner.outside||!r.owner.club)continue;
      list.push({code:r.code,name:r.owner.name,n:r.people.size,busy:!['lobby','hq'].includes(r.play)});
      if(list.length>=20)break;
    }
    return list;
  }
  function openChanged(){
    if(openQueued)return;
    openQueued=true;
    queueMicrotask(()=>{
      openQueued=false;
      const message={t:'openHouses',list:openList()};
      for(const q of online.values())if(q.club)send(q,message);
    });
  }
  function availabilityChanged(...people){
    if(people.some(q=>q?.home?.open))openChanged();
    for(const q of people)if(q?.club){
      for(const id of q.friends)if(online.get(id)?.friends.has(q.id)){
        if(!changedContacts.size)queueMicrotask(()=>{
          for(const key of changedContacts){const friend=online.get(key);if(friend)contacts(friend)}
          changedContacts.clear();
        });
        changedContacts.add(id);
      }
    }
  }
  const offerLife=180000;
  function revokeOffer(r,id,announce=true){
    const offer=r?.offers?.get(id);
    if(!offer)return;
    r.offers.delete(id);
    if(announce&&offer.delivered)send(online.get(id),{t:'inviteEnd',ticket:offer.ticket});
  }
  function clearOffers(r){
    if(r.offers)for(const id of r.offers.keys())revokeOffer(r,id);
  }
  function deliverOffer(r,q){
    const offer=r?.offers?.get(q.id);
    if(!offer)return;
    const host=r.owner,remaining=offer.until-Date.now();
    if(remaining<=0||host.home!==r||houses.get(r.code)!==r||host.outside||
       !['lobby','hq'].includes(r.play)||!q.club||!q.friends.has(host.id)||!host.friends.has(q.id)||
       q.home===r||q.home?.people.size>1||q.outside)return revokeOffer(r,q.id);
    if(q.ws.readyState!==1||q.ws.bufferedAmount>=300000)return;
    offer.delivered=true;
    send(q,{t:'invite',who:profile(host),code:r.code,ticket:offer.ticket,ttl:remaining});
  }
  function replayOffers(p){
    if(!p.club)return;
    for(const id of p.friends){
      const host=online.get(id);
      if(host&&host.home?.owner===host)deliverOffer(host.home,p);
    }
  }
  function offerGroup(r,p,id,other){
    if(!p.friends.has(id)||p!==r.owner)return;
    if(r.people.size>=6)return bad(p,'В группе уже шесть человек.');
    if(!['lobby','hq'].includes(r.play))return bad(p,'Дождись конца раунда.');
    const q=other?.friends.has(p.id)?other:null;
    if(q?.home===r)return bad(p,'Друг уже в твоей группе.');
    if(q&&availability(q)==='match')return bad(p,'Дождись конца раунда.');
    if(q&&availability(q)==='party')return bad(p,'Друг уже в другой группе.');
    const offers=r.offers??=new Map(),now=Date.now();
    if((offers.get(id)?.until||0)>now+offerLife-2000)return bad(p,'Приглашение уже отправлено.');
    const offer={ticket:hex(12),until:now+offerLife};
    offers.set(id,offer);
    if(q)deliverOffer(r,q);
    bad(p,offer.delivered?'Приглашение отправлено.':'Приглашение будет ждать друга 3 минуты.');
  }
  function markRecovering(user){
    for(const id of user.friends){
      const q=online.get(id);
      if(q?.club&&q.friends.has(user.id))(q.recovering??=new Map()).set(user.id,Date.now()+60000);
    }
  }
  function contacts(p){
    const peers=[...p.friends].map(k=>online.get(k)).filter(q=>q?.friends.has(p.id));
    // Only mutual friends receive availability. Never disclose other room codes.
    const where=Object.fromEntries(peers.map(q=>[q.id,availability(q)]));
    if(p.recovering)for(const [id,until] of p.recovering){
      if(online.has(id)||!p.friends.has(id)||until<=Date.now())p.recovering.delete(id);
      else where[id]='recovering';
    }
    send(p,{t:'online',ids:peers.map(q=>q.id),...(p.club?{where,presence:1,names:Object.fromEntries(peers.map(q=>[q.id,q.name]))}:{})});
  }
  function notify(p){contacts(p);for(const id of p.friends)if(online.has(id))contacts(online.get(id))}
  const readBoard=tasks=>{
    if(!Array.isArray(tasks))return [];
    const known=new Set(),out=[];
    for(const q of tasks.slice(0,56)){
      if(!q||typeof q.id!=='string'||!/^[0-9a-f]{20}$/.test(q.id)||known.has(q.id)||!valid(q.author)||!clean(q.title,160))continue;
      known.add(q.id);
      out.push({id:q.id,title:clean(q.title,160),author:q.author,by:clean(q.by,16),crew:Array.isArray(q.crew)?[...new Set(q.crew.filter(valid))].slice(0,6):[],done:q.done===true,...(Array.isArray(q.steps)?{steps:checklist(q.steps)}:{})});
    }
    return out;
  };
  function work(p,a){
    const r=p.home,b=r.board,task=b.find(x=>x.id===a.id);
    if(a.op==='create'){
      if(b.length>=56)return bad(p,'На доске уже 56 задач. Убери выполненные.');
      const title=clean(a.title,160);if(!title)return;
      const assignee=[...r.people].find(q=>q.id===a.assignee);
      b.unshift({title,id:hex(10),author:p.id,by:p.name,crew:assignee?[assignee.id]:[],done:false,...(Array.isArray(a.steps)?{steps:checklist(a.steps).map(s=>({...s,done:false}))}:{})});
    }else if(a.op==='clear'&&p===r.owner){
      for(let i=b.length-1;i>=0;i--)if(b[i].done)b.splice(i,1);
    }else if(task&&!task.done){
      const ix=task.crew.indexOf(p.id),canEdit=p===r.owner||task.author===p.id;
      if(a.op==='take'&&ix<0&&task.crew.length<6)task.crew.push(p.id);
      else if(a.op==='release'&&ix>=0)task.crew.splice(ix,1);
      else if(a.op==='delete'&&canEdit)b.splice(b.indexOf(task),1);
      else if(a.op==='assign'&&canEdit&&(a.assignee===''||[...r.people].some(q=>q.id===a.assignee)))task.crew=a.assignee?[a.assignee]:[];
      else if(a.op==='step'&&ix>=0&&Number.isInteger(a.index)&&task.steps?.[a.index])task.steps[a.index].done=a.done===true;
      else if(a.op==='done'&&(ix>=0||!task.crew.length)){
        if(task.steps?.some(q=>!q.done))return bad(p,'Заверши все шаги задачи.');
        if(ix<0)task.crew.push(p.id);
        task.done=true;
        for(const member of r.people)if(task.crew.includes(member.id))send(member,{t:'award',id:task.id});
      }else return bad(p,'Состав задачи изменился. Сначала присоединись к ней.');
    }else return;
    all(r,{t:'board',board:b});
  }
  function receive(p,m){
    const r=p.home;
    // Standalone play uses its own peer/voice transport. Keep the
    // existing lobby seats while the player uses that transport.
    if(p.club&&m.t==='rename'){
      const name=clean(m.name,16);
      if(!name||p.name===name)return;
      p.name=name;
      for(const t of r.board)if(t.author===p.id)t.by=name;
      for(const game of [r.chess,r.durak]){
        const player=game?.players?.find(v=>v.seat===p.seat);
        if(player)player.name=name;
      }
      roster(r);notify(p);
      if(r.play==='hq')all(r,{t:'board',board:r.board});
      return;
    }
    if(p.club&&m.t==='presence'){
      const now=Date.now();
      if(now-(p.presenceAt||0)<700)return;
      p.presenceAt=now;contacts(p);replayOffers(p);return;
    }
    if(p.club&&m.t==='dismissInvite'){
      const host=online.get(m.id),home=host?.home;
      if(host&&home?.owner===host&&home.offers?.get(p.id)?.ticket===m.ticket)revokeOffer(home,p.id,false);
      return;
    }
    if(p.club&&m.t==='outside'){
      if(typeof m.on!=='boolean'||!!p.outside===m.on)return;
      if(m.on&&r.play!=='lobby'){
        if(p===r.owner)return;
        leave(p);p.outside=true;own(p);return;
      }
      p.outside=m.on;
      if(m.on&&p===r.owner)clearOffers(r);
      if(m.on&&r.radio?.dj===p)radioReset(r);
      roster(r);availabilityChanged(p);return;
    }
    if(p.outside&&!['watch','mark','refresh'].includes(m.t))return;
    if(m.t==='duel')return duelRequest(r,p,m);
    if(duelling(r,p)&&['bonk','kick','carry','sit','task','pairs','draw','poker','chess','durak'].includes(m.t))return;
    if(r.hiding?.props?.[p.seat]&&(
      ['sit','carry','bonk','kick','task','draw','pairs'].includes(m.t)||
      (['poker','chess','durak','radio'].includes(m.t)&&!['watch','get','ack'].includes(m.op))
    ))clubReveal(r,p.seat);
    if(m.t==='radio')return radioMessage(r,p,m);
    if(m.t==='watch'||m.t==='refresh'||m.t==='mark')return sync(p,m);
    if(p.club&&['choose','launch','dispatch','back','sit','rise','carry','drop','place','bonk','kick','travel','getSketch','draw','hiding','poker','durak','chess','monster'].includes(m.t)){
      clubMessage(p,m);
      if(duelMember(r,p))duelCheck(r);
      return;
    }
    if(r.play!=='hq'&&['task','pairs','pose'].includes(m.t))return;
    if(m.t==='pose'){
      const f=(v,lo,hi)=>Number.isFinite(v)?Math.min(hi,Math.max(lo,v)):0;
      p.pos={body:f(m.body??m.yaw,-7,7),x:f(m.x,-130,130),z:f(m.z,-130,130),h:f(m.h,0,9),yaw:f(m.yaw,-7,7)};
      trace(p);
      if(duelMember(r,p))duelCheck(r);
      const origin=r.hiding?.origins?.[p.seat];
      if(origin&&(m.point===true||Math.hypot(p.pos.x-origin.x,p.pos.z-origin.z,p.pos.h-origin.h)>.25)){
        clubReveal(r,p.seat);
      }
      const {body,...position}=p.pos;
      all(r,{t:'pose',seat:p.seat,...position,...(p.club?{body:f(m.body??m.yaw,-7,7),duck:m.duck===true,slide:f(m.slide,0,1),tableNo:Number.isInteger(m.tableNo)?f(m.tableNo,0,128):0,pitch:f(m.pitch,-1.55,1.55),point:m.point===true,
        status:['free','focus','busy','play','rest'].includes(m.status)?m.status:'free'}:{}),
        activity:['work','rest','board'].includes(m.activity)?m.activity:'',left:Math.round(f(m.left,0,7200))},p);return;
    }
    if(m.t==='audio'){
      const q=[...r.people].find(v=>v.seat===m.to);
      if(q&&!q.outside&&q!==p&&(q===r.owner||p===r.owner)&&['voiceRoster','voiceBox','voiceKey'].includes(m.msg?.t)
        &&(m.msg.t!=='voiceRoster'||p===r.owner))send(q,{t:'audio',from:p.seat,msg:m.msg});
      return;
    }
    if(m.t==='wear'&&p.club){
      if(m.change===true&&Number.isInteger(m.look)&&m.look>=0&&m.look<=5){
        if([...r.people].some(v=>v!==p&&v.look===m.look))bad(p,'Цвет уже занят в этой группе.');
        else p.pref=p.look=m.look;
      }
      wear(p,m);roster(r);return;
    }
    if(m.t==='look'){
      const idx=Math.min(p.club?5:4,Math.max(0,m.look|0));
      if(p.club&&!m.levelOnly&&[...r.people].some(v=>v!==p&&v.look===idx))return bad(p,'Цвет уже занят в этой группе.');
      if(!m.levelOnly)p.pref=p.look=idx;
      p.level=Math.max(1,Math.min(9999,m.level|0));if(p.club)wear(p,p);roster(r);return}
    if(m.t==='task'){work(p,m);return}
    if(m.t==='pairs'){
      const next=hqDeal(r.pairs,m.action||{},p.name);
      if(next!==r.pairs&&next){r.pairs=next;all(r,{t:'pairs',pairs:next});pairsBot(r,all)}
      return;
    }
    if(m.t==='return'&&r.owner!==p){leave(p);own(p);return}
    if(m.t==='openHouse'){
      if(!p.club||r.owner!==p)return;
      r.open=m.on===true;openChanged();
      return bad(p,r.open?'Дом открыт: его видят все игроки в сети.':'Дом снова только для друзей и по ссылке.');
    }
    if(m.t==='join'){
      const target=houses.get(m.code);
      if(!target)return bad(p,'Дом не найден. Проверь код и связь с хозяином.');
      if(target.owner.club!==p.club)return bad(p,'Обновите игру на обоих устройствах.');
      if(target.owner.outside)return bad(p,'Хозяин в другом раунде. Попробуй позже.');
      if(!['lobby','hq'].includes(target.play))return bad(p,'Уже идёт раунд. Дождись возвращения в лобби.');
      if(target===r)return bad(p,'Ты уже в этом доме.');
      if(target.people.size>=6)return bad(p,'В доме уже шесть человек.');
      if(p===r.owner&&r.people.size>1)return bad(p,'Сначала дождись выхода гостей из твоего дома.');
      leave(p);enter(p,target);return;
    }
    if(!valid(m.id)||m.id===p.id)return;
    const other=online.get(m.id);
    if(p.club&&m.t==='invite')return offerGroup(r,p,m.id,other);
    if(m.t==='remove'){
      if(r.owner===p)revokeOffer(r,m.id);
      if(other&&other.home?.owner===other)revokeOffer(other.home,p.id);
      p.pending.delete(m.id);p.friends.delete(m.id);contacts(p);
      if(other){other.pending.delete(p.id);other.friends.delete(p.id);send(other,{t:'remove',id:p.id});contacts(other)}
      return;
    }
    if(!other)return bad(p,'Друг должен войти в профиль и быть в сети. Проверь его ID.');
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
    ws.alive=true;ws.missed=0;ws.on('pong',()=>{ws.alive=true;ws.missed=0});
    const timer=setTimeout(()=>ws.terminate(),15000);
    ws.on('error',()=>ws.terminate());
    ws.on('close',code=>{
      clearTimeout(timer);
      if(bridge&&bridges.get(bridge.channel)===bridge){
        bridges.delete(bridge.channel);
        bridge.snapshot=null;
        publish(bridge.channel,{t:'sync',connected:false});
      }
      if(user&&online.get(user.id)===user){
        if(user.club&&code!==1000&&code!==1008)markRecovering(user);
        online.delete(user.id);leave(user);notify(user);
      }
    });
    ws.on('message',(buf,binary)=>{
      if(ws.readyState!==1)return;
      ws.alive=true;ws.missed=0;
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
        // Only a reconnect from the exact same running page can retire
        // its own stale socket. A second tab still gets 'duplicate'.
        const tab=m.club===true&&typeof m.tab==='string'&&/^[a-f0-9]{32}$/.test(m.tab)?m.tab:null;
        const prior=online.get(id);
        if(prior&&(!tab||tab!==prior.tab)){ws.send(JSON.stringify({t:'duplicate'}));ws.close(1008);return}
        if(prior){online.delete(id);leave(prior);prior.ws.terminate()}
        clearTimeout(timer);
        user={id,ws,club:m.club===true,layout:normalizeLayout(m.layout),level:Math.min(9999,Math.max(1,m.level|0)),pref:Math.min(5,Math.max(0,m.look|0)),look:Math.min(4,Math.max(0,m.look|0)),name:clean(m.name,16),
          voice:m.voice===2?2:1,board:readBoard(m.board),asked:new Map(),pending:new Set(),
          friends:new Set(Array.isArray(m.friends)?m.friends.filter(valid).slice(0,64):[])};
        if(user.club)wear(user,m);
        ws.club=user.club;user.tab=tab;online.set(id,user);own(user);notify(user);replayOffers(user);
        if(user.club)send(user,{t:'openHouses',list:openList()});
      }catch{ws.close(1008)}
    });
  });
  const timer=setInterval(()=>{
    // The browser handles WS pongs independently of throttled JS timers.
    // One delayed heartbeat should not tear down a party on a desktop switch.
    for(const ws of wss.clients){
      if(!ws.alive&&++ws.missed>=(ws.club?3:1))ws.terminate();
      else if(ws.readyState===1){ws.alive=false;ws.ping()}
    }
    const now=Date.now();
    for(const q of online.values())if(q.recovering?.size&&[...q.recovering.values()].some(t=>t<=now))contacts(q);
    for(const r of houses.values())if(r.offers)for(const [id,offer] of r.offers)if(offer.until<=now)revokeOffer(r,id);
  },25000);
  timer.unref();wss.on('close',()=>clearInterval(timer));
}

// Shared cabinet "Пары". Only the room host deals cards and accepts picks.
// Names and all times are supplied by the host. No player clocks are compared.
function hqDeal(prev, action, name, now=Date.now(), byBot=false){
  if(!action || (action.type!=='new' && action.type!=='pick')) return prev;
  if(action.round!=null && action.round!==(prev?.round||0)) return prev;
  const fresh=action.type==='new', i=action.index;
  // A new round may also replace an untouched one, e.g. to add the bot.
  if(fresh ? prev&&!prev.done&&(prev.moves||prev.open.length) : prev?.done||!Number.isInteger(i)||i<0||i>11) return prev;
  // Against the bot people and the bot take turns; a miss passes the turn.
  const side=byBot?'bot':'you';
  if(!fresh&&(prev?.bot?prev.turn!==side:byBot)) return prev;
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
    if(fresh&&action.bot===true)Object.assign(s,{bot:true,turn:'you',botScore:0});
    if(fresh)return s;
  }
  if((s.matched & (1<<i)) || now<s.lock) return prev;
  const by=String(name||'Игрок').slice(0,24),seq=s.seq+1;
  if(s.open.length!==1)return {...s,seq,by,open:[i],lock:0};
  const first=s.open[0];
  if(first===i)return prev;
  const moves=s.moves+1;
  if(s.deck[first]!==s.deck[i])return {...s,seq,by,moves,open:[first,i],chain:0,lock:now+870,
    ...(s.bot?{turn:side==='bot'?'you':'bot'}:{})};
  const found=s.found+1,chain=s.chain+1,gain=100+(chain-1)*25;
  return {...s,seq,by,moves,open:[],matched:s.matched|(1<<first)|(1<<i),found,chain,gain,
          ...(byBot?{botScore:s.botScore+gain}:{score:s.score+gain}),done:found===6};
}
// The pairs bot remembers only cards it has seen face up, and forgets some.
function pairsBotPick(s,mind,random=Math.random){
  const free=[...Array(12).keys()].filter(i=>!(s.matched&(1<<i))&&!s.open.includes(i));
  const known=i=>mind.has(i)?mind.get(i):null;
  if(s.open.length===1){
    const a=s.open[0],face=s.deck[a];
    const match=free.find(i=>known(i)===face);
    if(match!=null&&random()>.08)return match;
    const unknown=free.filter(i=>known(i)==null);
    return (unknown.length?unknown:free)[Math.floor(random()*(unknown.length||free.length))];
  }
  for(const i of free)for(const j of free)if(i<j&&known(i)!=null&&known(i)===known(j)&&random()>.1)return i;
  const unknown=free.filter(i=>known(i)==null);
  return (unknown.length?unknown:free)[Math.floor(random()*(unknown.length||free.length))];
}
function pairsBot(r,all){
  const s=r.pairs;
  if(!s?.bot)return;
  const mind=r.pairsMind?.round===s.round?r.pairsMind:(r.pairsMind={round:s.round,cards:new Map()});
  for(const i of s.open)mind.cards.set(i,s.deck[i]);
  for(const i of mind.cards.keys())if(s.matched&(1<<i))mind.cards.delete(i);
  if(s.done||s.turn!=='bot'||r.pairsBotSeq===s.round+'-'+s.seq)return;
  r.pairsBotSeq=s.round+'-'+s.seq;
  const wait=Math.max(0,s.lock-Date.now())+800+Math.floor(Math.random()*700);
  const timer=setTimeout(()=>{
    if(r.pairs!==s)return;
    // A little forgetting keeps the bot human.
    for(const i of [...mind.cards.keys()])if(Math.random()<.04)mind.cards.delete(i);
    const index=pairsBotPick(s,mind.cards);
    const next=hqDeal(s,{type:'pick',index,round:s.round},'Бот Ася',Date.now(),true);
    if(next!==s&&next){r.pairs=next;all(r,{t:'pairs',pairs:next});pairsBot(r,all)}
  },wait);
  timer.unref?.();
}

// BEGIN MONSTER CORE
// 18.7 · "Монстр-яйцо". Pure helpers for the server-run chase on the
// townhouse ground floor: a walkability grid from the same collision boxes
// as desk placement, A* with corner-cutting, line of sight, and the bot
// brains. Bots are smarter, not faster: they plan routes, predict, ambush
// at doorways and lose track of what they cannot see.
const MONSTER={x0:-14.1,x1:14.3,z0:-11.7,z1:11.95,cell:.35,nest:{x:-9.03,z:5.6},speed:6.6,runner:5.6,reach:1.05,hand:1.7};
// 18.7: the game now runs on the Dust arena of the Dubai map. Its walls come
// from the client (they are generated there); the area and nest are fixed here.
const MONSTER_DUST={x0:-141.3,x1:-58.7,z0:-29.3,z1:49.3,nest:{x:-90,z:20}};
function monsterGrid(boxes=typeof clubPlan==='undefined'?[]:clubPlan.solid,area=MONSTER){
  const W=Math.ceil((area.x1-area.x0)/MONSTER.cell),H=Math.ceil((area.z1-area.z0)/MONSTER.cell);
  const open=new Uint8Array(W*H),floor=boxes.filter(b=>b[4]===0||b[4]===-1);
  for(let j=0;j<H;j++)for(let i=0;i<W;i++){
    const x=area.x0+(i+.5)*MONSTER.cell,z=area.z0+(j+.5)*MONSTER.cell;
    open[j*W+i]=floor.some(b=>Math.abs(x-b[0])<b[2]+.2&&Math.abs(z-b[1])<b[3]+.2)?0:1;
  }
  const g={W,H,open,x0:area.x0,z0:area.z0,area};
  // Doorways: open cells squeezed between walls on two opposite sides.
  g.doors=[];
  for(let j=2;j<H-2;j++)for(let i=2;i<W-2;i++){
    if(!open[j*W+i])continue;
    const shut=(di,dj)=>!open[(j+dj)*W+i+di];
    if(shut(-2,0)&&shut(2,0)&&!shut(0,-2)&&!shut(0,2)||shut(0,-2)&&shut(0,2)&&!shut(-2,0)&&!shut(2,0))g.doors.push(j*W+i);
  }
  return g;
}
const monsterCell=(g,x,z)=>{
  const i=Math.floor((x-g.x0)/MONSTER.cell),j=Math.floor((z-g.z0)/MONSTER.cell);
  return i<0||j<0||i>=g.W||j>=g.H?-1:j*g.W+i;
};
const monsterPoint=(g,c)=>({x:g.x0+(c%g.W+.5)*MONSTER.cell,z:g.z0+(Math.floor(c/g.W)+.5)*MONSTER.cell});
function monsterFree(g,x,z){const c=monsterCell(g,x,z);return c>=0&&!!g.open[c]}
// Nearest walkable cell, so a goal next to furniture still resolves.
function monsterSnap(g,x,z){
  const c=monsterCell(g,x,z);
  if(c>=0&&g.open[c])return c;
  let best=-1,d=Infinity;
  const ci=Math.floor((x-g.x0)/MONSTER.cell),cj=Math.floor((z-g.z0)/MONSTER.cell);
  for(let dj=-4;dj<=4;dj++)for(let di=-4;di<=4;di++){
    const i=ci+di,j=cj+dj;if(i<0||j<0||i>=g.W||j>=g.H||!g.open[j*g.W+i])continue;
    if(di*di+dj*dj<d){d=di*di+dj*dj;best=j*g.W+i}
  }
  return best;
}
function monsterSees(g,a,b){
  const steps=Math.ceil(Math.hypot(b.x-a.x,b.z-a.z)/(MONSTER.cell*.5));
  for(let k=1;k<steps;k++){
    const t=k/steps;
    if(!monsterFree(g,a.x+(b.x-a.x)*t,a.z+(b.z-a.z)*t))return false;
  }
  return true;
}
function monsterPath(g,from,to){
  const s=monsterSnap(g,from.x,from.z),e=monsterSnap(g,to.x,to.z);
  if(s<0||e<0)return [];
  const W=g.W,cost=new Float32Array(g.open.length).fill(Infinity),prev=new Int32Array(g.open.length).fill(-1);
  const heap=[[0,s]],h=c=>Math.hypot(c%W-e%W,Math.floor(c/W)-Math.floor(e/W));
  cost[s]=0;
  let n=0;
  while(heap.length&&n++<20000){
    let bi=0;for(let k=1;k<heap.length;k++)if(heap[k][0]<heap[bi][0])bi=k;
    const [,c]=heap[bi];heap[bi]=heap.at(-1);heap.pop();
    if(c===e)break;
    const ci=c%W,cj=Math.floor(c/W);
    for(let dj=-1;dj<=1;dj++)for(let di=-1;di<=1;di++){
      if(!di&&!dj)continue;
      const i=ci+di,j=cj+dj;if(i<0||j<0||i>=W||j>=g.H)continue;
      const k=j*W+i;if(!g.open[k])continue;
      if(di&&dj&&(!g.open[cj*W+i]||!g.open[j*W+ci]))continue;
      const v=cost[c]+(di&&dj?1.414:1);
      if(v<cost[k]){cost[k]=v;prev[k]=c;heap.push([v+h(k),k])}
    }
  }
  if(prev[e]<0&&e!==s)return [];
  const cells=[];for(let c=e;c!==-1;c=prev[c]){cells.push(c);if(c===s)break}
  cells.reverse();
  // String-pull: skip every waypoint still in plain sight (cuts corners).
  const pts=cells.map(c=>monsterPoint(g,c)),out=[];
  let at={x:from.x,z:from.z};
  for(let k=0;k<pts.length;k++){
    if(k===pts.length-1||!monsterSees(g,at,pts[k+1])){out.push(pts[k]);at=pts[k]}
  }
  return out;
}
// Walk along a planned path at a fixed speed. Returns the new pose.
function monsterStep(g,me,path,speed,dt){
  let left=speed*dt;
  while(left>0&&path.length){
    const p=path[0],dx=p.x-me.x,dz=p.z-me.z,d=Math.hypot(dx,dz);
    if(d<=left){me.x=p.x;me.z=p.z;left-=d;path.shift();continue}
    me.x+=dx/d*left;me.z+=dz/d*left;me.yaw=Math.atan2(-dx,-dz);left=0;
  }
  return me;
}
// The AI monster. It perceives with a reaction delay (callers pass poses
// from ~0.3 s ago), sees only along open lines, predicts where a runner is
// heading, and when it has lost everyone it waits at the doorway nearest
// to where they were last seen.
function monsterThink(g,bot,runners,now,random=Math.random){
  const mind=bot.mind??={seen:{},plan:0,goal:null,wait:0};
  let best=null;
  for(const q of runners){
    const d=Math.hypot(q.x-bot.x,q.z-bot.z);
    if(d<16&&monsterSees(g,bot,q)){
      const old=mind.seen[q.id];
      const dt=old?Math.max(.1,(now-old.at)/1000):1;
      mind.seen[q.id]={x:q.x,z:q.z,vx:old?(q.x-old.x)/dt:0,vz:old?(q.z-old.z)/dt:0,at:now};
      if(!best||d<best.d)best={q,d};
    }
  }
  if(now<mind.plan&&bot.path?.length)return bot.path;
  mind.plan=now+350+random()*200;
  if(best){
    const s=mind.seen[best.q.id],lead=Math.min(1.1,best.d/MONSTER.speed);
    let gx=s.x+s.vx*lead,gz=s.z+s.vz*lead;
    if(!monsterFree(g,gx,gz)){gx=s.x;gz=s.z}
    mind.goal={x:gx,z:gz,kind:'chase'};
  }else{
    const memory=Object.values(mind.seen).filter(v=>now-v.at<7000).sort((a,b)=>b.at-a.at)[0];
    if(memory&&mind.goal?.kind!=='search'&&mind.goal?.kind!=='ambush'){
      mind.goal={x:memory.x+memory.vx*.8,z:memory.z+memory.vz*.8,kind:'search'};
    }else if(!mind.goal||Math.hypot(mind.goal.x-bot.x,mind.goal.z-bot.z)<.6){
      if(mind.goal?.kind==='ambush'&&now<mind.wait)return [];
      // Ambush at the doorway nearest the last known position.
      const ref=memory||runners[Math.floor(random()*runners.length)]||bot;
      const doors=g.doors.map(c=>monsterPoint(g,c)).sort((a,b)=>Math.hypot(a.x-ref.x,a.z-ref.z)-Math.hypot(b.x-ref.x,b.z-ref.z));
      const door=doors[Math.floor(random()*Math.min(3,doors.length))]||monsterPoint(g,monsterSnap(g,ref.x,ref.z));
      mind.goal={...door,kind:'ambush'};mind.wait=now+2500+random()*1500;
    }
  }
  return bot.path=monsterPath(g,bot,mind.goal);
}
// A runner bot: when the monster is close and in sight, it flees to the
// spot that is far away and out of the monster's line of sight.
function runnerThink(g,bot,monster,now,random=Math.random){
  const mind=bot.mind??={plan:0};
  if(now<mind.plan&&bot.path?.length)return bot.path;
  mind.plan=now+450+random()*300;
  const d=Math.hypot(monster.x-bot.x,monster.z-bot.z),seen=d<11&&monsterSees(g,monster,bot);
  if(!seen&&d>5){
    if(random()<.7)return bot.path=[];
  }
  let best=null;
  for(let k=0;k<26;k++){
    const a=random()*Math.PI*2,r=3+random()*7,x=bot.x+Math.cos(a)*r,z=bot.z+Math.sin(a)*r;
    if(!monsterFree(g,x,z))continue;
    const p={x,z},far=Math.hypot(x-monster.x,z-monster.z);
    // Never run past the monster; prefer cover.
    const toward=(x-bot.x)*(monster.x-bot.x)+(z-bot.z)*(monster.z-bot.z)>0;
    const score=far+(monsterSees(g,monster,p)?0:5)-(toward?8:0)-r*.15;
    if(!best||score>best.score)best={p,score};
  }
  return bot.path=best?monsterPath(g,bot,best.p):[];
}
// END MONSTER CORE
