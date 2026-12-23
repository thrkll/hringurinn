/**
 * Engine loops at several rpm from one recording of an idling engine.
 *
 * Pitch-synchronous granular resynthesis: the recording is cut into grains, one per firing
 * pulse, and the grains are laid out again at the firing interval of the target rpm. Unlike
 * plain pitch-shifting, this keeps the resonances of the recording (exhaust, body, cabin), so
 * higher rpm sound like the same engine turning faster rather than a sped-up tape. The runtime
 * crossfades between neighbouring loops and pitch-shifts each by less than ±25 %.
 *
 * Pure functions on sample arrays: no DOM or Web Audio APIs (tested in Node).
 */
import { random } from './buffers.ts';

export interface EngineSource {
  /** Firing interval in samples. */
  period: number;
  /** Engine speed of the recording (from the firing interval). */
  rpm: number;
  /** Sample position of each firing pulse (its envelope peak). */
  marks: Int32Array;
}

/**
 * Finds the firing interval near `hintRpm` (within −30 %…+40 %) by autocorrelation of the
 * amplitude envelope, and a mark at every firing pulse.
 */
export function analyseEngine(x: Float32Array, rate: number, hintRpm: number, firingPerRev: number): EngineSource {
  // Amplitude envelope at about 2 kHz.
  const block = Math.max(1, Math.round(rate / 2000));
  const n = Math.floor(x.length / block);
  const env = new Float32Array(n);
  let mean = 0;
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < block; j++) s += Math.abs(x[i * block + j]);
    env[i] = s / block;
    mean += env[i] / n;
  }
  for (let i = 0; i < n; i++) env[i] -= mean;

  const envRate = rate / block;
  const hintHz = (hintRpm / 60) * firingPerRev;
  const minLag = Math.max(2, Math.floor(envRate / (hintHz * 1.4)));
  const maxLag = Math.min(n - 2, Math.ceil(envRate / (hintHz * 0.7)));
  const ac = new Float64Array(maxLag + 2);
  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    let s = 0;
    for (let i = 0; i + lag < n; i++) s += env[i] * env[i + lag];
    ac[lag] = s / (n - lag);
  }
  let best = minLag;
  for (let lag = minLag; lag <= maxLag; lag++) if (ac[lag] > ac[best]) best = lag;
  const denom = ac[best - 1] - 2 * ac[best] + ac[best + 1];
  const lagEnv = best + (denom < 0 ? (0.5 * (ac[best - 1] - ac[best + 1])) / denom : 0);
  const period = lagEnv * block;

  // Phase of the pulses: fold the envelope over one period, then refine each mark locally.
  const bins = Math.max(1, Math.round(lagEnv));
  const fold = new Float64Array(bins);
  for (let i = 0; i < n; i++) fold[Math.floor(i % lagEnv) % bins] += env[i];
  let phase = 0;
  for (let b = 1; b < bins; b++) if (fold[b] > fold[phase]) phase = b;
  const marks: number[] = [];
  const reach = Math.max(1, Math.round(lagEnv * 0.2));
  for (let t = phase; t < n; t += lagEnv) {
    const c = Math.round(t);
    let m = c;
    for (let i = Math.max(0, c - reach); i <= Math.min(n - 1, c + reach); i++) if (env[i] > env[m]) m = i;
    marks.push(Math.round((m + 0.5) * block));
  }
  return { period, rpm: ((rate / period) * 60) / firingPerRev, marks: Int32Array.from(marks) };
}

/**
 * A seamless loop of about `seconds` at `rpm`: grains chosen at random (never the same twice in
 * a row) and overlap-added with Hann windows at the target firing interval. Normalised to an RMS
 * of 0.2.
 */
export function buildEngineLoop(x: Float32Array, src: EngineSource, rpm: number, rate: number, seconds: number, seed: number): Float32Array {
  const len = Math.round(seconds * rate);
  const hop0 = (src.period * src.rpm) / rpm;
  const count = Math.max(1, Math.round(len / hop0));
  const hop = len / count; // exact, so the loop is seamless
  const L = Math.max(2, Math.round(2 * hop));
  const pre = Math.round(0.2 * L); // grains start a little before the pulse peak
  const win = new Float32Array(L);
  for (let i = 0; i < L; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / L);
  const usable: number[] = [];
  for (const m of src.marks) if (m - pre >= 0 && m - pre + L <= x.length) usable.push(m - pre);
  const out = new Float32Array(len);
  if (usable.length === 0) return out;
  const r = random(seed);
  let prev = -1;
  for (let k = 0; k < count; k++) {
    let g = Math.floor(r() * usable.length);
    if (g === prev && usable.length > 1) g = (g + 1) % usable.length;
    prev = g;
    const start = usable[g];
    const at = Math.round(k * hop);
    for (let i = 0; i < L; i++) out[(at + i) % len] += x[start + i] * win[i];
  }
  let sum = 0;
  for (let i = 0; i < len; i++) sum += out[i] * out[i];
  const rms = Math.sqrt(sum / len);
  if (rms > 0) for (let i = 0; i < len; i++) out[i] *= 0.2 / rms;
  return out;
}
