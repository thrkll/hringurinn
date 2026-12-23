/**
 * Procedurally generated audio buffers, made once when sound starts: looping noise textures for
 * wind and tyres, and a reverb impulse response. Seeded, so every run sounds the same.
 */

/** Small deterministic PRNG (mulberry32), returning numbers in [0, 1). */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normalise(d: Float32Array, peak: number): void {
  let max = 0;
  for (let i = 0; i < d.length; i++) max = Math.max(max, Math.abs(d[i]));
  if (max > 0) for (let i = 0; i < d.length; i++) d[i] *= peak / max;
}

/**
 * Makes [0, length − fade) loop seamlessly: the start is crossfaded from the samples that follow
 * the loop end, so playback continues smoothly across the loop point.
 */
function seamless(d: Float32Array, fade: number): void {
  const n = d.length - fade;
  for (let i = 0; i < fade; i++) {
    const w = i / fade;
    d[i] = d[i] * w + d[n + i] * (1 - w);
  }
}

export interface LoopBuffer {
  buffer: AudioBuffer;
  /** Seconds: set as the source's loopEnd so that the crossfaded tail is skipped. */
  loopEnd: number;
}

function loop(ctx: BaseAudioContext, seconds: number, fill: (d: Float32Array, rate: number) => void): LoopBuffer {
  const rate = ctx.sampleRate;
  const fade = Math.round(rate * 0.05);
  const buffer = ctx.createBuffer(1, Math.round(rate * seconds) + fade, rate);
  const d = buffer.getChannelData(0);
  fill(d, rate);
  seamless(d, fade);
  return { buffer, loopEnd: (d.length - fade) / rate };
}

/** White noise. */
export function whiteNoise(ctx: BaseAudioContext, seconds: number, seed: number): LoopBuffer {
  return loop(ctx, seconds, (d) => {
    const r = random(seed);
    for (let i = 0; i < d.length; i++) d[i] = r() * 2 - 1;
    normalise(d, 0.9);
  });
}

/**
 * Gravel crunch: a dense stream of short, randomly loud noise grains (stones under the tyre)
 * over a quiet noise floor. Played faster with speed, which raises both density and pitch.
 */
export function crunchNoise(ctx: BaseAudioContext, seconds: number, seed: number): LoopBuffer {
  return loop(ctx, seconds, (d, rate) => {
    const r = random(seed);
    for (let i = 0; i < d.length; i++) d[i] = (r() * 2 - 1) * 0.06;
    const grains = Math.round(seconds * 260);
    for (let g = 0; g < grains; g++) {
      const start = Math.floor(r() * d.length);
      const amp = 0.15 + r() ** 2 * 0.85;
      const tau = rate * (0.0006 + r() * 0.0025);
      const len = Math.min(d.length - start, Math.round(tau * 5));
      for (let i = 0; i < len; i++) d[start + i] += (r() * 2 - 1) * amp * Math.exp(-i / tau);
    }
    normalise(d, 0.9);
  });
}

/**
 * Off-road rumble: brown noise (deep, soft) with occasional low thumps from bumps and tussocks.
 */
export function rumbleNoise(ctx: BaseAudioContext, seconds: number, seed: number): LoopBuffer {
  return loop(ctx, seconds, (d, rate) => {
    const r = random(seed);
    let b = 0;
    for (let i = 0; i < d.length; i++) {
      b = b * 0.985 + (r() * 2 - 1) * 0.1;
      d[i] = b;
    }
    const thumps = Math.round(seconds * 7);
    for (let k = 0; k < thumps; k++) {
      const start = Math.floor(r() * d.length);
      const f = 35 + r() * 45;
      const amp = 0.4 + r() * 1.2;
      const len = Math.min(d.length - start, Math.round(rate * 0.12));
      for (let i = 0; i < len; i++) d[start + i] += amp * Math.sin((2 * Math.PI * f * i) / rate) * Math.exp((-i / rate) * 30);
    }
    normalise(d, 0.9);
  });
}

/**
 * Stereo reverb impulse response: decaying noise that darkens over time (−60 dB at the end).
 */
export function impulseResponse(ctx: BaseAudioContext, seconds: number, seed: number): AudioBuffer {
  const rate = ctx.sampleRate;
  const n = Math.round(rate * seconds);
  const buffer = ctx.createBuffer(2, n, rate);
  const r = random(seed);
  for (let c = 0; c < 2; c++) {
    const d = buffer.getChannelData(c);
    let lp = 0;
    for (let i = 0; i < n; i++) {
      const t = i / n;
      // One-pole low-pass whose cutoff falls along the tail.
      const k = 0.9 - 0.8 * t;
      lp += (r() * 2 - 1 - lp) * k;
      d[i] = lp * Math.exp(-6.9 * t) * (i < rate * 0.01 ? i / (rate * 0.01) : 1);
    }
  }
  return buffer;
}
