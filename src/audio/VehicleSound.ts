/**
 * Vehicle sound: engine, tyres (by surface) and wind, synthesised with Web Audio.
 *
 * - Engine: crossfade loops derived from a recorded idle, with filtered intake noise.
 *   A quiet oscillator covers loading and failed downloads.
 * - Tyres: three looping noise textures (buffers.ts), each faded by the share of grounded wheels
 *   on that kind of surface: a band-passed hiss on asphalt, a granular crunch on gravel and a deep
 *   rumble with thumps off-road. The crunch and rumble play faster with speed.
 * - Wind: low-passed noise whose level and brightness rise with speed.
 *
 * All nodes are made once; update() only sets AudioParam targets (no allocation).
 */
import { analyseEngine, buildEngineLoop } from './engineLoops.ts';
import { config } from '../config.ts';
import type { LoopBuffer } from './buffers.ts';

const ASPHALT = 0;
const GRAVEL = 1;
const OFFROAD = 2;

export interface VehicleSoundBuses {
  engine: AudioNode;
  tyres: AudioNode;
  wind: AudioNode;
}

export interface VehicleSoundBuffers {
  white: LoopBuffer;
  crunch: LoopBuffer;
  rumble: LoopBuffer;
}

export function loopSource(ctx: BaseAudioContext, b: LoopBuffer, offset: number): AudioBufferSourceNode {
  const s = ctx.createBufferSource();
  s.buffer = b.buffer;
  s.loop = true;
  s.loopEnd = b.loopEnd;
  s.start(0, offset % b.loopEnd);
  return s;
}

export class VehicleSound {
  private readonly ctx: AudioContext;
  private readonly fallback: OscillatorNode;
  private readonly fallbackGain: GainNode;
  private readonly loops: { source: AudioBufferSourceNode; level: GainNode }[] = [];
  private readonly engineFilter: BiquadFilterNode;
  private readonly engineGain: GainNode;
  private readonly intakeFilter: BiquadFilterNode;
  private readonly intakeGain: GainNode;
  private readonly asphaltFilter: BiquadFilterNode;
  private readonly gravel: AudioBufferSourceNode;
  private readonly rumble: AudioBufferSourceNode;
  private readonly tyreGain: GainNode[];
  private readonly windFilter: BiquadFilterNode;
  private readonly windGain: GainNode;
  /** Tyre sound category by surface index (SurfaceModel.keys). */
  private category = new Int8Array(0);
  private readonly share = new Float64Array(3);
  private load = 0;
  /** Electric car: no combustion engine; a quiet motor whine rising with speed instead. */
  electric = false;
  private readonly whine: OscillatorNode;
  private readonly whineGain: GainNode;

  constructor(ctx: AudioContext, buses: VehicleSoundBuses, buffers: VehicleSoundBuffers) {
    this.ctx = ctx;
    const gain = (value: number, to: AudioNode) => {
      const g = ctx.createGain();
      g.gain.value = value;
      g.connect(to);
      return g;
    };
    const filter = (type: BiquadFilterType, frequency: number, q: number, to: AudioNode) => {
      const f = ctx.createBiquadFilter();
      f.type = type;
      f.frequency.value = frequency;
      f.Q.value = q;
      f.connect(to);
      return f;
    };

    // ---- engine ----
    this.engineGain = gain(0, buses.engine);
    this.engineFilter = filter('lowpass', 400, 0.9, this.engineGain);
    this.fallbackGain = gain(0.04, this.engineFilter);
    this.fallback = ctx.createOscillator();
    this.fallback.connect(this.fallbackGain);
    this.fallback.start();
    void this.loadEngine().catch(err => console.warn('Engine sample unavailable', err));
    this.intakeGain = gain(0, this.engineGain);
    this.intakeFilter = filter('bandpass', 600, 1.4, this.intakeGain);
    loopSource(ctx, buffers.white, 0).connect(this.intakeFilter);
    this.whineGain = gain(0, buses.engine);
    this.whine = ctx.createOscillator();
    this.whine.type = 'triangle';
    this.whine.connect(filter('lowpass', 2500, 0.7, this.whineGain));
    this.whine.start();


    // ---- tyres ----
    this.tyreGain = [gain(0, buses.tyres), gain(0, buses.tyres), gain(0, buses.tyres)];
    this.asphaltFilter = filter('bandpass', 500, 0.7, this.tyreGain[ASPHALT]);
    loopSource(ctx, buffers.white, 0.7).connect(this.asphaltFilter);
    this.gravel = loopSource(ctx, buffers.crunch, 0);
    this.gravel.connect(filter('highpass', 500, 0.5, filter('lowpass', 6500, 0.5, this.tyreGain[GRAVEL])));
    this.rumble = loopSource(ctx, buffers.rumble, 0);
    this.rumble.connect(filter('lowpass', 420, 0.6, this.tyreGain[OFFROAD]));

    // ---- wind ----
    this.windGain = gain(0, buses.wind);
    this.windFilter = filter('lowpass', 300, 0.5, filter('highpass', 70, 0.5, this.windGain));
    loopSource(ctx, buffers.white, 1.3).connect(this.windFilter);
  }

  /** Maps the surface names of SurfaceModel.keys to tyre sound categories (once). */
  setSurfaceKeys(keys: readonly string[]): void {
    const map = config.audio.surfaceSound;
    this.category = Int8Array.from(keys, (k) => {
      const c = map[k];
      return c === 'asphalt' ? ASPHALT : c === 'gravel' ? GRAVEL : OFFROAD;
    });
  }

  private async loadEngine(): Promise<void> {
    const ctx = this.ctx;
    const response = await fetch(`${import.meta.env.BASE_URL}sounds/engine-idle.mp3`);
    if (!response.ok) throw new Error(response.statusText);
    const recording = await ctx.decodeAudioData(await response.arrayBuffer());
    const samples = recording.getChannelData(0);
    const engine = config.audio.engine;
    const analysis = analyseEngine(samples, ctx.sampleRate, engine.idleRpm, engine.firingPerRev);
    const loops = engine.loopRpm.map(rpm => {
      const data = buildEngineLoop(samples, analysis, rpm, ctx.sampleRate, 1, rpm);
      if (!data.some(value => value !== 0)) throw new Error('Empty engine loop');
      const buffer = ctx.createBuffer(1, data.length, ctx.sampleRate);
      buffer.getChannelData(0).set(data);
      const level = ctx.createGain();
      level.gain.value = 0;
      level.connect(this.engineFilter);
      const source = loopSource(ctx, { buffer, loopEnd: buffer.duration }, 0);
      source.connect(level);
      return { source, level };
    });
    this.loops.push(...loops);
    this.fallbackGain.gain.setTargetAtTime(0, ctx.currentTime, 0.04);
    this.fallback.stop(ctx.currentTime + 0.3);
  }

  /**
   * speed: signed forward speed (m/s); load: 0..1 throttle; firingHz and rpmFraction (0 idle …
   * 1 redline) from the Gearbox; wheelSurface: surface index per wheel; grounded: bit i set when
   * wheel i touches the ground; dt: seconds since the last update.
   */
  update(speed: number, load: number, firingHz: number, rpmFraction: number, wheelSurface: Int32Array, grounded: number, dt: number): void {
    const t = this.ctx.currentTime;
    const s = Math.abs(speed);
    this.load += (load - this.load) * (1 - Math.exp(-dt / 0.15));
    const l = this.load;

    // Engine.
    const f = firingHz;
    const engine = config.audio.engine;
    const rpm = f * 60 / engine.firingPerRev;
    const pitches = engine.loopRpm;
    if (!this.loops.length) this.fallback.frequency.setTargetAtTime(f * 2, t, 0.03);
    for (let i = 0; i < this.loops.length; i++) {
      const loop = this.loops[i];
      const pitch = pitches[i];
      const neighbour = pitches[rpm < pitch ? i - 1 : i + 1];
      const weight = neighbour === undefined ? 1 : Math.max(0, 1 - (rpm - pitch) / (neighbour - pitch));
      loop.level.gain.setTargetAtTime(Math.sqrt(weight), t, 0.04);
      if (weight > 0) loop.source.playbackRate.setTargetAtTime(rpm / pitch, t, 0.025);
    }
    this.engineFilter.frequency.setTargetAtTime(Math.min(9000, 160 + f * (2.5 + 7 * l)), t, 0.05);
    const combustion = this.electric ? 0 : 1;
    this.engineGain.gain.setTargetAtTime(combustion * (0.3 + 0.7 * l) * (0.55 + 0.45 * rpmFraction), t, 0.06);
    this.intakeFilter.frequency.setTargetAtTime(Math.min(6000, 300 + f * 5), t, 0.05);
    this.intakeGain.gain.setTargetAtTime(0.08 * l * (0.3 + rpmFraction), t, 0.08);
    // The motor whine follows the motor speed (fixed gear: proportional to road speed).
    this.whine.frequency.setTargetAtTime(90 + 22 * s, t, 0.05);
    this.whineGain.gain.setTargetAtTime(this.electric ? 0.03 * (0.25 + 0.75 * l) * Math.min(1, s / 4) : 0, t, 0.08);

    // Tyres: share of wheels on each kind of surface (wheels in the air make no sound).
    const sh = this.share;
    sh[0] = sh[1] = sh[2] = 0;
    const n = wheelSurface.length;
    for (let i = 0; i < n; i++) if (grounded & (1 << i)) sh[this.category[wheelSurface[i]] ?? OFFROAD] += 1 / n;
    const asphalt = Math.min(1, s / 32) ** 1.3 * 0.7;
    const gravel = Math.min(1, s / 10) ** 0.8;
    const rough = Math.min(1, s / 12);
    this.tyreGain[ASPHALT].gain.setTargetAtTime(sh[ASPHALT] * asphalt, t, 0.08);
    this.tyreGain[GRAVEL].gain.setTargetAtTime(sh[GRAVEL] * gravel * 0.8, t, 0.08);
    this.tyreGain[OFFROAD].gain.setTargetAtTime(sh[OFFROAD] * rough, t, 0.08);
    this.asphaltFilter.frequency.setTargetAtTime(350 + 14 * s, t, 0.1);
    this.gravel.playbackRate.setTargetAtTime(Math.min(3, 0.35 + s / 14), t, 0.1);
    this.rumble.playbackRate.setTargetAtTime(Math.min(3, 0.4 + s / 12), t, 0.1);

    // Wind.
    this.windGain.gain.setTargetAtTime(Math.min(1, (s / 60) ** 1.7), t, 0.15);
    this.windFilter.frequency.setTargetAtTime(250 + 30 * s, t, 0.15);
  }

  /** Fades everything out (no vehicle, e.g. while loading). */
  silence(): void {
    const t = this.ctx.currentTime;
    this.engineGain.gain.setTargetAtTime(0, t, 0.2);
    this.whineGain.gain.setTargetAtTime(0, t, 0.2);
    for (const g of this.tyreGain) g.gain.setTargetAtTime(0, t, 0.1);
    this.windGain.gain.setTargetAtTime(0, t, 0.2);
  }
}
