// Rock scatter (src/terrain/scatter.ts): the same place always gets the same rocks, whatever the
// order of generation; rocks sit on the ground, partly buried; roads and steep slopes stay clear.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.ts';
import { chunkCapacity, scatterChunk, ROCK_STRIDE, R_GX, R_GZ, R_SY, R_Y, type ScatterGround } from '../src/terrain/scatter.ts';

const cfg = config.rocks;
// Synthetic ground: rolling hills, lava in the west half and moss in the east, a road along gz = 100.
const height = (gx: number, gz: number) => 200 + 8 * Math.sin(gx / 60) * Math.cos(gz / 45);
const ground: ScatterGround = {
  material: (gx) => (gx < 128 ? 'lava' : 'moss'),
  height,
  onRoad: (_gx, gz, margin) => Math.abs(gz - 100) <= 4 + margin,
};
const run = (cx: number, cz: number) => {
  const out = new Float32Array(chunkCapacity(cfg) * ROCK_STRIDE);
  const n = scatterChunk(cx, cz, cfg, ground, out);
  return out.slice(0, n * ROCK_STRIDE);
};

test('scatter is deterministic and independent of generation order', () => {
  const a = [run(0, 0), run(1, 0), run(0, 1), run(1, 1)];
  const b = [run(1, 1), run(0, 1), run(1, 0), run(0, 0)].reverse();
  for (let k = 0; k < 4; k++) assert.deepEqual(a[k], b[k]);
  assert.ok(a.reduce((s, x) => s + x.length / ROCK_STRIDE, 0) > 50, 'lava and moss chunks have rocks');
});

test('rocks sit on the ground, partly buried, and keep off the road', () => {
  for (let cz = 0; cz < 4; cz++) {
    for (let cx = 0; cx < 4; cx++) {
      const d = run(cx, cz);
      for (let o = 0; o < d.length; o += ROCK_STRIDE) {
        const h = height(d[o + R_GX], d[o + R_GZ]);
        const bottom = d[o + R_Y] - d[o + R_SY];
        const top = d[o + R_Y] + d[o + R_SY];
        assert.ok(bottom < h && top > h, 'the rock straddles the ground');
        // The material is read at a jittered point, so near the lava/moss line either rule applies.
        const buried = (m: string) => Math.abs(bottom - (h - 2 * d[o + R_SY] * (cfg.rules[m].bury ?? cfg.bury))) < 1e-3;
        assert.ok(buried('lava') || buried('moss'), 'buried by the configured fraction');
        assert.ok(Math.abs(d[o + R_GZ] - 100) > 4 + cfg.roadMargin, 'clear of the road');
      }
    }
  }
});

test('every rock lies inside its own chunk', () => {
  for (const [cx, cz] of [[0, 0], [3, 1], [-2, 5]]) {
    const d = run(cx, cz);
    for (let o = 0; o < d.length; o += ROCK_STRIDE) {
      assert.equal(Math.floor(d[o + R_GX] / cfg.chunk), cx);
      assert.equal(Math.floor(d[o + R_GZ] / cfg.chunk), cz);
    }
  }
});

test('a chunk waits while its ground is not loaded', () => {
  const out = new Float32Array(chunkCapacity(cfg) * ROCK_STRIDE);
  assert.equal(scatterChunk(0, 0, cfg, { ...ground, material: () => null }, out), -1);
  assert.equal(scatterChunk(0, 0, cfg, { ...ground, height: (gx, gz) => (gx > 30 ? null : height(gx, gz)) }, out), -1);
});

test('surveyed trees replace planted settlement trees in chunks a photo shows', async () => {
  const { R_KIND, TREE_KIND } = await import('../src/terrain/scatter.ts');
  const town: ScatterGround = {
    material: () => 'urban',
    height,
    onRoad: () => false,
    nearBuilding: () => true,
  };
  const trees = (d: Float32Array) => {
    const out: number[][] = [];
    for (let o = 0; o < d.length; o += ROCK_STRIDE) if (d[o + R_KIND] >= TREE_KIND) out.push([d[o + R_GX], d[o + R_GZ], d[o + R_SY]]);
    return out;
  };
  const go = (g: ScatterGround) => {
    const out = new Float32Array(chunkCapacity(cfg) * ROCK_STRIDE);
    return out.slice(0, scatterChunk(2, 3, cfg, g, out) * ROCK_STRIDE);
  };
  const planted = trees(go(town));
  assert.ok(planted.length > 0, 'a town chunk has planted trees');
  const list = new Float32Array([2 * 64 + 10, 3 * 64 + 20, 3, 2 * 64 + 40, 3 * 64 + 50, 1]);
  const survey = (state: number) => ({ chunkState: () => state, chunkTrees: (cx: number, cz: number) => (cx === 2 && cz === 3 ? list : null) });
  assert.equal(scatterChunk(2, 3, cfg, { ...town, survey: survey(-1) }, new Float32Array(chunkCapacity(cfg) * ROCK_STRIDE)), -1, 'waits for the survey file');
  const covered = trees(go({ ...town, survey: survey(1) }));
  assert.equal(covered.length, 2, 'only the surveyed trees on a photo');
  assert.deepEqual(covered.map((t) => [t[0], t[1]]), [[138, 212], [168, 242]]);
  const s = cfg.trees.survey;
  assert.ok(covered[0][2] >= 3 * s.heightPerRadius * 0.9 - 1e-6 && covered[0][2] <= 3 * s.heightPerRadius * 1.1 + 1e-6, 'height from the crown radius');
  assert.equal(covered[1][2], s.height[0], 'small crowns clamp to the least height');
  const mapped = trees(go({ ...town, survey: survey(0) }));
  assert.equal(mapped.length, planted.length + 2, 'off the photo: mapped trees add to the planted ones');
});
