/**
 * The roar of falls nearby: a deep rumble and a splashing hiss (two bands of noise), as loud as
 * TerrainManager.fallLoudness says at the car. All nodes are made once.
 */
import { loopSource } from './VehicleSound.ts';
import type { LoopBuffer } from './buffers.ts';

export class WaterSound {
  private readonly ctx: AudioContext;
  private readonly level: GainNode;

  constructor(ctx: AudioContext, out: AudioNode, white: LoopBuffer, rumble: LoopBuffer) {
    this.ctx = ctx;
    this.level = ctx.createGain();
    this.level.gain.value = 0;
    this.level.connect(out);
    const deep = ctx.createBiquadFilter();
    deep.type = 'lowpass';
    deep.frequency.value = 320;
    const deepGain = ctx.createGain();
    deepGain.gain.value = 1;
    loopSource(ctx, rumble, 0.7).connect(deep).connect(deepGain).connect(this.level);
    const hiss = ctx.createBiquadFilter();
    hiss.type = 'bandpass';
    hiss.frequency.value = 1300;
    hiss.Q.value = 0.45;
    const hissGain = ctx.createGain();
    hissGain.gain.value = 0.22;
    loopSource(ctx, white, 1.3).connect(hiss).connect(hissGain).connect(this.level);
  }

  /** Loudness 0–1 (eased over about a second). */
  set(loudness: number): void {
    this.level.gain.setTargetAtTime(loudness, this.ctx.currentTime, 0.8);
  }
}
