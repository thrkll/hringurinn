import { chromium } from 'playwright-core';
const browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-gpu-blocklist', '--use-angle=d3d11'] });
for (const [w, h, tag] of [[1280, 720, 'desktop'], [800, 450, 'small'], [390, 844, 'phone']]) {
  const page = await browser.newPage({ viewport: { width: w, height: h } });
  const problems = [];
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
  const t0 = Date.now();
  await page.goto('http://localhost:5173/?mute=1&time=16');
  await page.waitForTimeout(800);
  await page.screenshot({ path: `test-results/fresh-${tag}-0-title-early.png` });
  await page.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 90000 });
  const ready = (Date.now() - t0) / 1000;
  await page.waitForTimeout(1000);
  await page.screenshot({ path: `test-results/fresh-${tag}-1-title.png` });
  for (const screen of ['Cars', 'Settings', 'Controls']) {
    await page.getByRole('button', { name: screen, exact: true }).click();
    await page.waitForTimeout(400);
    await page.screenshot({ path: `test-results/fresh-${tag}-2-${screen.toLowerCase()}.png` });
    await page.getByRole('button', { name: 'Back', exact: true }).click();
  }
  await page.getByRole('button', { name: 'Drive', exact: true }).click();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `test-results/fresh-${tag}-3-drive.png` });
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(5000);
  await page.keyboard.up('KeyW');
  await page.screenshot({ path: `test-results/fresh-${tag}-4-driving.png` });
  console.log(tag, `ready ${ready.toFixed(1)} s`, problems.length ? problems : 'console clean');
  await page.close();
}
await browser.close();
