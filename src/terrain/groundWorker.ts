/**
 * Fetches and triangulates town ground files off the main thread: receives { id, url }, answers
 * { id, mesh } with a transferable vertex array, or { id, error }.
 */
import { triangulateGround, type GroundFile } from './ground.ts';

self.onmessage = async (e: MessageEvent<{ id: number; url: string }>) => {
  const { id, url } = e.data;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const mesh = triangulateGround((await res.json()) as GroundFile);
    postMessage({ id, mesh }, { transfer: [mesh.vertices.buffer] });
  } catch (err) {
    postMessage({ id, error: String(err) });
  }
};
