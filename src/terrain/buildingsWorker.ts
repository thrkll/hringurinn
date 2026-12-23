/**
 * Fetches and decodes building files off the main thread (a city's file is several MB of JSON):
 * receives { id, url }, answers { id, data } with transferable typed arrays, or { id, error }.
 */
import { parseBuildings, type BuildingFile } from './buildings.ts';

self.onmessage = async (e: MessageEvent<{ id: number; url: string }>) => {
  const { id, url } = e.data;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = parseBuildings((await res.json()) as BuildingFile);
    postMessage({ id, data: d }, { transfer: [d.kind.buffer, d.height.buffer, d.roof.buffer, d.flags.buffer, d.wallColour.buffer, d.roofColour.buffer, d.start.buffer, d.xs.buffer, d.zs.buffer, d.box.buffer] });
  } catch (err) {
    postMessage({ id, error: String(err) });
  }
};
