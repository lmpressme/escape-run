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
    const target = route === '/signal/peerjs' ? signal : route === '/room' ? relay : null;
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
    for (const group of [signal, relay]) {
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
