// Menu thumbnails (public/models/<id>.webp, 512×256, transparent) rendered through the game's
// VehicleView. Needs the dev server: node scripts/car-thumbnails.mjs [ids…] [--url http://localhost:5173/]
import { chromium } from 'playwright-core';
import sharp from 'sharp';
const args = process.argv.slice(2);
const urlAt = args.indexOf('--url');
const base = urlAt >= 0 ? args.splice(urlAt, 2)[1] : 'http://localhost:5173/';
const browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-gpu-blocklist', '--use-angle=d3d11'] });
const page = await browser.newPage({ viewport: { width: 512, height: 256 } });
page.on('pageerror', (e) => console.error('page error', e.message));
const ids = args.length ? args : await (async () => { await page.goto(`${base}?menu=0&mute=1`); await page.waitForFunction(() => window.app?.carIds); return page.evaluate(() => window.app.carIds); })();
for (const id of ids) {
  await page.goto(`${base}scripts/thumb/index.html?car=${id}`);
  await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
  const png = await page.locator('canvas').screenshot({ omitBackground: true });
  await sharp(png).webp({ quality: 85, alphaQuality: 90 }).toFile(`public/models/${id}.webp`);
  console.log('wrote', `public/models/${id}.webp`);
}
await browser.close();
