import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PlaceSet } from '../src/terrain/places.ts';

test('places: the nearest place relative to its radius wins', () => {
  const set = new PlaceSet({
    version: 1,
    kinds: [
      { name: 'town', label: 'town', radius: 1500, discover: true },
      { name: 'waterfall', label: 'waterfall', radius: 250, discover: true },
      { name: 'farm', label: 'farm', radius: 250, discover: false },
    ],
    places: [[0, 'Town', 1000, 1000, -1], [1, 'Foss', 1500, 1000, 40], [2, 'Bær', 5000, 5000, -1]],
  });
  assert.equal(set.discoverable, 2);
  assert.equal(set.at(1000, 1000), 0, 'town centre');
  assert.equal(set.at(1450, 1000), 1, 'near the waterfall, though inside the town radius');
  assert.equal(set.at(5100, 5000), 2, 'a farm');
  assert.equal(set.at(9000, 9000), -1, 'nowhere');
  assert.equal(set.key(1), 'waterfall:Foss');
});
