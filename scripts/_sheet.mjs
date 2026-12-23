import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
const [out, width, ...files] = process.argv.slice(2);
const browser = await chromium.launch({ channel: 'msedge' });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
const imgs = files.map((f) => `<div style="position:relative;margin:2px"><img style="width:${width}px" src="data:image/png;base64,${readFileSync(f).toString('base64')}"><span style="position:absolute;left:4px;top:2px;color:#ff0;font:12px sans-serif;text-shadow:0 1px 2px #000">${f.replace(/.*fresh-|\.png/g, '')}</span></div>`).join('');
await page.setContent(`<body style="margin:0;display:flex;flex-wrap:wrap;align-items:flex-start;background:#222">${imgs}</body>`);
await page.screenshot({ path: out, type: 'jpeg', quality: 80, fullPage: true });
await browser.close();
