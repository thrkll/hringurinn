import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
const out = 'test-results';
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=d3d11'] });
const problems = [];
for (const [w, h] of [[1280, 720], [820, 600]]) {
  const page = await browser.newPage({ viewport: { width: w, height: h } });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
  await page.goto('http://localhost:5173/');
  await page.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 60000 });
  if (w === 1280) {
    await page.click('button.menu-btn:text-matches("^(Settings|Stillingar)$")');
    await page.waitForTimeout(300);
    await page.$eval('.menu-scroll', (e) => (e.scrollTop = 1000));
    await page.screenshot({ path: `${out}/ui-10-settings-sound.png` });
    await page.$$eval('input[type=range]', (els) => {
      const set = (e, v) => { e.value = String(v); e.dispatchEvent(new Event('input')); e.dispatchEvent(new Event('change')); };
      const n = els.length; set(els[n - 4], 2); set(els[n - 3], 0.5); set(els[n - 2], 0.25); set(els[n - 1], 0.4); // mouse sensitivity, then the volumes
    });
    console.log(JSON.stringify(await page.evaluate(() => { const s = window.app.settings.values; return { sens: s.mouseSensitivity, vol: s.volume, fx: s.effectsVolume, radio: s.radioVolume, saved: localStorage.getItem('hringurinn.settings.v1') }; })));
    await page.click('button.menu-btn:text-matches("^(Back|Til baka)$")');
  }
  await page.click('button.menu-btn:text-matches("^(Drive|Aka)$")');
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(2500);
  await page.keyboard.up('KeyW');
  const mix = await page.evaluate(() => {
    const audio = window.app.audio;
    return [audio.master.gain.value, audio.effects.gain.value, audio.radioBus.gain.value,
      audio.vehicleSound.loops.length, !!document.pointerLockElement];
  });
  console.log('Master, effects, radio, loops, mouse capture', mix);
  assert.ok(mix[3] > 0);
  if (w === 1280) {
    assert.ok(Math.abs(mix[0] - 0.5) < 0.01);
    assert.ok(Math.abs(mix[1] - 0.25) < 0.01);
    assert.ok(Math.abs(mix[2] - 0.22) < 0.01);
  }
  await page.screenshot({ path: `${out}/ui-11-footer-${w}.png` });
  console.log(w, 'mode', await page.evaluate(() => window.app.menu.mode), 'kmh', await page.evaluate(() => window.app.vehicle.forwardSpeed * 3.6));
  await page.evaluate(() => localStorage.clear());
  await page.close();
}
assert.deepEqual(problems, []);
await browser.close();
