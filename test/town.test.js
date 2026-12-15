'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

// Exercise the geometry and controllers shipped in the single-file client.
const html = readFileSync(join(__dirname, '../client/index.html'), 'utf8');
const walls = JSON.parse(html.match(/function buildTown\(\)\{\s*walls=(\[.*?\])\.concat\(townStairWalls\(\)\);/)[1]);
const controller = html.slice(html.indexOf('const townFlights='), html.indexOf('const townRails='));
const { townCollide, townGround, townMoveAI, townSafePoint } = new Function(
  'ARENA_X', 'ARENA_Z', 'walls', controller + `
  walls.push(...townStairWalls());
  townFurniture();
  return { townCollide, townGround, townMoveAI, townSafePoint };
`)(42, 40, walls);

const corridors = {
  A: [[-4.95, 1.1], [-4.95, 3.4], [-3.42, 3.4], [-3.42, 6.65]],
  B: [[7.1, -1.55], [7.1, -4.17], [4.585, -4.17], [4.585, -6.6]]
};

for (const [wing, route] of Object.entries(corridors)) {
  test('Townhouse ' + wing + ' — walk and sprint through the ground-floor door both ways', () => {
    for (const path of [route, [...route].reverse()]) {
      for (const step of [.04, .145]) {
        let [x, z] = path[0];
        for (const [tx, tz] of path.slice(1)) {
          const n = Math.ceil(Math.hypot(tx - x, tz - z) / step);
          const dx = (tx - x) / n, dz = (tz - z) / n;
          for (let i = 0; i < n; i++) {
            ({x, z} = townCollide(x + dx, z + dz, .43, 0, 0));
            assert.equal(townGround(x, z, 0), 0);
          }
          assert.ok(Math.hypot(x - tx, z - tz) < .001, 'blocked at ' + [x, z]);
        }
      }
    }
  });

  test('Townhouse ' + wing + ' — the corridor and stairs above have separate paths', () => {
    const [x, z] = route[2];
    assert.equal(townSafePoint(x, z, 0).height, 0);
    assert.ok(townSafePoint(x, z, 5).height > 4);
    assert.ok(townGround(x, z, 5) > 4);
    for (const path of [route, [...route].reverse()]) {
      const bot = { x: path[0][0], z: path[0][1], height: 0 };
      const [tx, tz] = path.at(-1);
      for (let i = 0; i < 60; i++) {
        townMoveAI(bot, tx, tz, 0, .15);
        assert.equal(bot.height, 0);
      }
      assert.ok(Math.hypot(bot.x - tx, bot.z - tz) < .05);
    }
  });
}

test('Townhouse A — approach diagonally from the lift and slide past the door frame', () => {
  let p = {x: -4.86, z: 1.15};
  for (let i = 0; i < 140 && p.z < 6; i++) {
    p = townCollide(p.x + Math.sin(2.7) * .055, p.z - Math.cos(2.7) * .055, .43, 0, 0);
    assert.equal(townGround(p.x, p.z, 0), 0);
  }
  assert.ok(p.z >= 6);
  assert.ok(p.x < -2.37, 'crossed the fridge');
});
