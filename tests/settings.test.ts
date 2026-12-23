/** Player settings and Auto quality. Run with: npm test */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.ts';
import { AutoQuality, SettingsStore } from '../src/ui/settings.ts';

// Minimal browser globals for the store (Node has no location; localStorage is stubbed).
const storage = new Map<string, string>();
const g = globalThis as unknown as Record<string, unknown>;
g.location = { search: '' };
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v) },
});

test('defaults to Auto at its start level; presets set the quality options', () => {
  storage.clear();
  const s = new SettingsStore();
  assert.equal(s.values.quality, 'auto');
  assert.equal(s.values.view, config.ui.presets[config.ui.auto.start].view);
  s.set('quality', 'low');
  assert.equal(s.values.view, config.ui.presets.low.view);
  assert.equal(s.values.detail, false);
});

test('a hand-changed option makes the preset custom, and it is saved', () => {
  storage.clear();
  const s = new SettingsStore();
  s.set('quality', 'high');
  s.set('view', 9000);
  assert.equal(s.values.quality, 'custom');
  const again = new SettingsStore();
  assert.equal(again.values.quality, 'custom');
  assert.equal(again.values.view, 9000);
  assert.equal(again.values.lod, config.ui.presets.high.lod);
});

test('ignores corrupt or mistyped storage', () => {
  storage.clear();
  storage.set(config.ui.storageKey, JSON.stringify({ quality: 'ultra', view: 'far', units: 'mph' }));
  const s = new SettingsStore();
  assert.equal(s.values.quality, 'auto');
  assert.equal(typeof s.values.view, 'number');
  assert.equal(s.values.units, 'mph');
  storage.set(config.ui.storageKey, '{not json');
  assert.equal(new SettingsStore().values.quality, 'auto');
});

test('Auto steps down when the GPU is slow, up when it is fast, and does not oscillate', () => {
  const a = new AutoQuality();
  const run = (gpuMs: number | null, frameMs: number, level: 'low' | 'medium' | 'high') => {
    a.reset();
    let result = null;
    for (let t = 0; t < config.ui.auto.window + 1 && result === null; t += frameMs / 1000) result = a.update(frameMs / 1000, gpuMs, level);
    return result;
  };
  assert.equal(run(3, 16.7, 'medium'), 'high');
  assert.equal(run(15, 16.7, 'high'), 'medium');
  assert.equal(run(3, 16.7, 'medium'), null); // stepped down from high: stays
  assert.equal(run(8, 16.7, 'medium'), null);
  assert.equal(run(null, 40, 'medium'), 'low'); // no GPU timer: slow frames step down
  assert.equal(run(null, 16.7, 'low'), null); // and never up without a GPU timer
});

test('car choice survives a reload and rejects unknown vehicles', () => {
  storage.clear();
  const s = new SettingsStore();
  assert.equal(s.values.car, 'polo');
  for (const id of ['suzuki', 'volvo', 'polo'] as const) {
    s.set('car', id);
    assert.equal(new SettingsStore().values.car, id);
  }
  storage.set(config.ui.storageKey, JSON.stringify({ car: 'constructor' }));
  assert.equal(new SettingsStore().values.car, 'polo');
  storage.clear();
});
