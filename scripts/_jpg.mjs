import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
const browser = await chromium.launch({ channel: 'msedge' });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const a = process.argv.slice(2);
for (let i = 0; i < a.length; i += 2) {
  await page.setContent(`<body style="margin:0"><img src="data:image/png;base64,${readFileSync(a[i]).toString('base64')}"></body>`);
  await page.screenshot({ path: a[i + 1], type: 'jpeg', quality: 82 });
}
await browser.close();
