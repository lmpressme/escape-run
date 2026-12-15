'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once, on } = require('node:events');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const path = require('node:path');
const WebSocket = require('ws');

let child, addr, base;

before(async () => {
  child = spawn(process.execPath, [require.resolve('../server.js')], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  const [line] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(7000) });
  addr = String(line).match(/127\.0\.0\.1:\d+/)[0];
  base = 'http://' + addr;
});

after(async () => {
  if (child?.exitCode === null && child.kill()) {
    await once(child, 'exit', { signal: AbortSignal.timeout(10000) });
  }
});

async function digest(stream) {
  const hash = createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

test('health, compressed game, static content boundary', async () => {
  assert.deepEqual(await (await fetch(base + '/health')).json(), { ok: true });
  const response = await fetch(base + '/?case=1', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/html/);
  assert.equal(response.headers.get('content-encoding'), 'gzip');
  const file = path.join(__dirname, '../client/index.html');
  assert.equal(await digest(response.body), await digest(createReadStream(file)));
  for (const resource of ['server.js', 'package.json', '.git/config', 'README.md']) {
    assert.equal((await fetch(base + '/' + resource)).status, 404);
  }
});

test('same-origin PeerJS negotiation', { timeout: 5000 }, async t => {
  const id = await (await fetch(base + '/signal/peerjs/id')).text();
  const ws = new WebSocket('ws://' + addr + '/signal/peerjs?key=peerjs&id=' + id + '&token=test', { origin: base });
  t.after(() => ws.terminate());
  const [data] = await once(ws, 'message', { signal: t.signal });
  assert.equal(JSON.parse(data).type, 'OPEN');
});

test('room registration, five guests, bidirectional messages, capacity and cleanup', {timeout: 12000}, async t => {
  const sockets = new Set();
  t.after(() => { for (const ws of sockets) ws.terminate(); });
  const code = '0079';

  async function connect(first, reply = ['ready']) {
    const ws = new WebSocket('ws://' + addr + '/room', {origin: 'http://' + addr});
    sockets.add(ws);
    const stream = on(ws, 'message', {close: ['close'], signal: t.signal});
    const client = {
      send: packet => ws.send(JSON.stringify(packet)),
      read: async packet => {
        const {value, done} = await stream.next();
        assert.ok(!done, 'closed before ' + JSON.stringify(packet));
        assert.deepEqual(JSON.parse(value[0].toString()), packet);
      },
      close: () => ws.close(),
      closed: new Promise(resolve => ws.once('close', resolve))
    };
    await once(ws, 'open');
    client.send(first);
    await client.read(reply);
    return client;
  }
  async function reject(packet, reason) {
    const peer = await connect(packet, ['err', reason]);
    assert.equal(await peer.closed, 1008);
  }
  const host = await connect(['host', code]);
  await reject(['host', code], 'busy');
  const guests = [];
  for (let i = 1; i <= 5; ++i) {
    const key = String(i).padStart(32,'0');
    const guest = await connect(['join', code, null, key]);
    await host.read(['enter', i, null, key]);
    guests.push(guest);
    guest.send(['data', {t: 'hello', nick:'Игрок ' + i}]);
    await host.read(['data', i, {t: 'hello', nick:'Игрок ' + i}]);
    host.send(['data', i, {t:'welcome', id:i}]);
    await guest.read(['data', {t:'welcome', id:i}]);
  }
  await reject(['join', code, null, '6'.repeat(32)], 'full');
  const first = guests.shift();
  first.close();
  await host.read(['leave', 1]);
  const backfill = await connect(['join', code, null, '7'.repeat(32)]);
  await host.read(['enter', 6, null, '7'.repeat(32)]);
  host.send(['kick', 6]);
  assert.equal(await backfill.closed, 1000);
  await host.read(['leave', 6]);
  host.close();
  for (const guest of guests) assert.equal(await guest.closed, 1001);
  await reject(['join', code, null], 'missing');
  const again = await connect(['host', code]);
  await connect(['join', code, 'next']);
  await again.read(['enter', 1, 'next', null]);
});
