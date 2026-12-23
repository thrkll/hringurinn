import { preview } from 'vite';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
// Run after npm run build. Each selection must survive reload and drive in the built game.
const server = await preview({preview:{port:4183,host:'127.0.0.1'}});
const browser = await chromium.launch({channel:'msedge'});
try {
  const page = await browser.newPage({viewport:{width:1280,height:720}});
  const errors = [];
  page.on('pageerror', e=>errors.push(e.message));
  page.on('console', m=>{if(m.type()==='error')errors.push(m.text())});
  page.setDefaultTimeout(8000);
  await page.goto(server.resolvedUrls.local[0]);
  const click = name=>page.getByRole('button',{name}).first().click();
  const ready = ()=>page.waitForFunction(()=>window.app?.state==='driving');
  await ready();
  const list = await page.evaluate(()=>window.app.carIds.map(id=>[id,window.app.carInfo(id).name,window.app.carInfo(id).wheelRadius]));
  for (const [id,name,radius] of [...list.slice(1),list[0]]) {
    await click(/^(Cars|Bílar)$/);
    await click(name);
    await page.waitForFunction(id=>window.app.settings.values.car===id,id);
    await page.reload();
    await ready();
    assert.equal(await page.evaluate(()=>window.app.settings.values.car),id);
    await click(/^(Drive|Aka)$/);
    await page.keyboard.down('w');
    const result = await page.evaluate(async ()=>{
      const a=window.app;
      const times=[];
      for(let i=0;i<120;i++)times.push(await new Promise(resolve=>requestAnimationFrame(resolve)));
      const dt=times.slice(1).map((t,i)=>t-times[i]).sort((a,b)=>a-b);
      return {median:dt[59],speed:a.vehicle.forwardSpeed,radius:a.vehicle.controller.wheelRadius(0),draws:a.env.renderer.info.render.calls};
    });
    await page.keyboard.up('w');
    console.log(id,result);
    assert.ok(result.speed > 2);
    assert.ok(Math.abs(result.radius - radius) < 1e-5);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
  }
  assert.deepEqual(errors,[]);
} finally {
  await browser.close();
  server.httpServer.close();
}
