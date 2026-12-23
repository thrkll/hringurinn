import { chromium } from 'playwright-core';
const out = 'test-results';
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=d3d11'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const problems = [];
page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && problems.push(`${m.type()}: ${m.text()}`));
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
await page.goto('http://localhost:5173/?menu=0');
await page.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 90000 });
await page.waitForTimeout(2000);
const st = () => page.evaluate(() => {
  const r = window.app.chase; const c = r.mode === 'drone' ? r.drone : r.chase;
  return { mode: r.mode, locked: r.input.locked, yawOff: +c.yawOffset.toFixed(3), pitchOff: +c.pitchOffset.toFixed(3), turnYaw: +c.turnYaw.toFixed(3), kmh: +(window.app.vehicle.forwardSpeed * 3.6).toFixed(1), near: window.app.env.camera.near, fov: window.app.env.camera.fov };
});
await page.mouse.move(640, 360);
await page.mouse.click(640, 360);
await page.waitForTimeout(300);
console.log('after click', await st());
// Move without a button.
for (let i = 1; i <= 20; i++) await page.mouse.move(640 + i * 10, 360 + i * 3);
await page.waitForTimeout(200);
console.log('after buttonless move', await st());
await page.screenshot({ path: `${out}/cam-20-look.png` });
await page.waitForTimeout(3000);
console.log('stopped 3 s later (should keep offset)', await st());
await page.keyboard.down('KeyW');
await page.waitForTimeout(4500);
console.log('driving 4.5 s (should recentre)', await st());
await page.keyboard.down('KeyA');
await page.waitForTimeout(1200);
console.log('steering left (turnYaw < 0)', await st());
await page.screenshot({ path: `${out}/cam-21-turn.png` });
await page.keyboard.up('KeyA');
await page.keyboard.up('KeyW');
// Free camera releases the lock; back to chase.
await page.keyboard.press('KeyC');
await page.waitForTimeout(300);
console.log('free', await st());
await page.keyboard.press('KeyC');
await page.waitForTimeout(300);
console.log('back', await st());
// Fallback drag without lock.
await page.evaluate(() => document.exitPointerLock());
await page.waitForTimeout(200);
await page.evaluate(() => { window.app.chase.input.requestLock = () => {}; });
await page.mouse.move(640, 360); await page.mouse.down();
for (let i = 1; i <= 10; i++) await page.mouse.move(640 - i * 20, 360);
await page.mouse.up();
console.log('drag fallback (yawOff < 0)', await st());
// Teleport onto the longest paved road segment for the hood near-plane check.
await page.evaluate(() => {
  const n = window.app.roads; let best = -1, len = 0;
  for (let i = 0; i < n.ax.length; i++) { const l = Math.hypot(n.bx[i] - n.ax[i], n.bz[i] - n.az[i]); const cls = n.roadCls[n.segRoad[i]]; if (cls <= 3 && l > len) { len = l; best = i; } }
  const mx = (n.ax[best] + n.bx[best]) / 2, mz = (n.az[best] + n.bz[best]) / 2;
  // road coordinates are grid-relative: convert back to scene
  window.__seg = { best, len, mx, mz };
});
console.log(await page.evaluate(() => window.__seg));
console.log('problems', problems);
await browser.close();
