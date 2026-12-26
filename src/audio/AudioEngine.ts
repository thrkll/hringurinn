/**
 * Sound: owns the AudioContext, the mixer (master → limiter → speakers, with buses for engine,
 * tyres, wind and radio), the vehicle sound and the radio.
 *
 * Browsers only allow audio after a user gesture, so the context is created on the first key
 * press or click. It is suspended while the tab is hidden or the sound is muted. update() runs
 * every frame but only does work every config.audio.updateInterval seconds, and never allocates.
 */
import { config } from '../config.ts';
import { tr } from '../ui/i18n.ts';
import type { DriveInput, VehiclePhysics } from '../vehicle/VehiclePhysics.ts';
import { crunchNoise, rumbleNoise, whiteNoise } from './buffers.ts';
import { Gearbox } from './Gearbox.ts';
import { Radio } from './Radio.ts';
import { VehicleSound } from './VehicleSound.ts';
import { WaterSound } from './WaterSound.ts';

export class AudioEngine {
  ctx: AudioContext | null = null;
  radio: Radio | null = null;
  muted = config.audio.muted;
  /** Receives short messages for the HUD (radio station, mute). */
  onMessage: (text: string) => void = () => {};
  private master: GainNode | null = null;
  private effects: GainNode | null = null;
  private radioBus: GainNode | null = null;
  private vehicleSound: VehicleSound | null = null;
  private readonly gearbox = new Gearbox();
  private surfaceKeys: readonly string[] = [];
  private timer = 0;
  private vehicleActive = false;
  private paused = false;
  private suspendTimer = 0;
  private readonly unlock = () => this.start();
  private noise: AudioBuffer | null = null;
  private waterSound: WaterSound | null = null;
  private falls = 0;

  constructor() {
    window.addEventListener('keydown', this.unlock, true);
    window.addEventListener('pointerdown', this.unlock, true);
    document.addEventListener('visibilitychange', () => this.applyRunning());
  }

  /** How loud falls are at the car (0–1, TerrainManager.fallLoudness). */
  setFalls(loudness: number): void {
    this.falls = loudness;
  }

  /** Surface names by index (SurfaceModel.keys), to pick the tyre sound for each wheel. */
  setSurfaceKeys(keys: readonly string[]): void {
    this.surfaceKeys = keys;
    this.vehicleSound?.setSurfaceKeys(keys);
  }

  /**
   * Once per frame. `vehicle` is null when there is no car to hear (loading).
   */
  update(dt: number, vehicle: VehiclePhysics | null, drive: DriveInput, wheelSurface: Int32Array): void {
    const vs = this.vehicleSound;
    if (!vs || this.ctx!.state !== 'running') return;
    this.timer += dt;
    if (this.timer < config.audio.updateInterval) return;
    const step = this.timer;
    this.timer = 0;
    this.waterSound?.set(this.paused ? 0 : this.falls);
    if (this.paused) return;
    if (!vehicle) {
      if (this.vehicleActive) vs.silence();
      this.vehicleActive = false;
      return;
    }
    this.vehicleActive = true;
    vs.electric = vehicle.spec.motor === 'electric';
    const speed = vehicle.forwardSpeed;
    // The brake pedal reverses once (nearly) stopped: then it is the throttle.
    const load = speed < 0.5 && drive.brake > 0 && drive.throttle === 0 ? drive.brake : drive.throttle;
    const rpm = this.gearbox.update(speed, load, step);
    const e = config.audio.engine;
    let grounded = 0;
    for (let i = 0; i < vehicle.wheelCount; i++) if (vehicle.controller.wheelIsInContact(i)) grounded |= 1 << i;
    vs.update(speed, load, this.gearbox.firingHz, (rpm - e.idleRpm) / (e.redlineRpm - e.idleRpm), wheelSurface, grounded, step);
  }

  /**
   * A crash (strength 0..1: a thud and crunch) or an explosion (a long, low boom). Nodes are made
   * per event (rare), not per frame.
   */
  bang(strength: number, explosion = false): void {
    const ctx = this.ctx;
    if (!ctx || !this.effects || !this.noise || ctx.state !== 'running') return;
    const t = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.playbackRate.value = explosion ? 0.35 : 0.8;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(explosion ? 1800 : 900 + 2500 * strength, t);
    lp.frequency.exponentialRampToValueAtTime(explosion ? 90 : 200, t + (explosion ? 2.5 : 0.35));
    const g = ctx.createGain();
    const peak = explosion ? 1.2 : 0.25 + 0.75 * Math.min(1, strength);
    g.gain.setValueAtTime(peak, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + (explosion ? 3 : 0.5));
    src.connect(lp).connect(g).connect(this.effects);
    src.start(t, Math.random() * 3);
    src.stop(t + (explosion ? 3.1 : 0.6));
  }

  /** A tree snapping (0..1 by its size): a short woody crack, then the crown's rustle. Nodes per event (rare). */
  snap(strength: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.effects || !this.noise || ctx.state !== 'running') return;
    const t = ctx.currentTime;
    const s = Math.min(1, Math.max(0, strength));
    for (const [type, freq, q, peak, length] of [
      ['bandpass', 1400 - 500 * s, 1.2, 0.18 + 0.35 * s, 0.12], // crack
      ['highpass', 2500, 0.7, 0.05 + 0.1 * s, 0.7], // leaves and twigs
    ] as const) {
      const src = ctx.createBufferSource();
      src.buffer = this.noise;
      const f = ctx.createBiquadFilter();
      f.type = type;
      f.frequency.value = freq;
      f.Q.value = q;
      const g = ctx.createGain();
      g.gain.setValueAtTime(peak, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + length);
      src.connect(f).connect(g).connect(this.effects);
      src.start(t, Math.random() * 3);
      src.stop(t + length + 0.05);
    }
  }

  /** A soft two-note chime (a place discovered). Nodes per event (rare). */
  chime(): void {
    const ctx = this.ctx;
    if (!ctx || !this.effects || ctx.state !== 'running') return;
    const t = ctx.currentTime;
    [659.25, 987.77].forEach((f, k) => {
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.value = f;
      const g = ctx.createGain();
      const t0 = t + k * 0.16;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.12, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 1.4);
      o.connect(g).connect(this.effects!);
      o.start(t0);
      o.stop(t0 + 1.5);
    });
  }

  private horn: GainNode | null = null;
  /** Whether the horn sounds now (it starts on the next call once the audio is running). */
  private hornOn = false;

  /**
   * The horn while `on` (H held): twin tones like a car's two electric horns, sawtooth through a
   * band-pass for the buzz. The oscillators are made once and then only faded in and out.
   */
  setHorn(on: boolean): void {
    const ctx = this.ctx;
    if (on === this.hornOn || !ctx || !this.effects || ctx.state !== 'running') return;
    this.hornOn = on;
    const h = config.audio.horn;
    if (!this.horn) {
      this.horn = ctx.createGain();
      this.horn.gain.value = 0;
      const band = ctx.createBiquadFilter();
      band.type = 'bandpass';
      band.frequency.value = h.bandHz;
      band.Q.value = h.q;
      this.horn.connect(band).connect(this.effects);
      for (const f of h.tones) {
        const o = ctx.createOscillator();
        o.type = 'sawtooth';
        o.frequency.value = f;
        o.connect(this.horn);
        o.start();
      }
    }
    const g = this.horn.gain;
    const t = ctx.currentTime;
    g.cancelScheduledValues(t);
    g.setTargetAtTime(on ? h.level : 0, t, (on ? h.attack : h.release) / 3);
  }

  /** Mute key (N). */
  toggleMute(): void {
    this.muted = !this.muted;
    this.applyRunning();
    this.onMessage(this.muted ? tr('Sound off (N)', 'Hljóð af (N)') : tr('Sound on', 'Hljóð á'));
  }

  /** R: radio on, next station, off after the last. */
  radioNext(): void {
    if (this.radio) this.radio.next();
    else this.onMessage(tr('Sound is not available in this browser', 'Hljóð er ekki í boði í þessum vafra'));
  }

  /** Shift+R. */
  radioOff(): void {
    this.radio?.off();
  }

  /** While the game is paused or a menu is open: vehicle sound stops and the radio is ducked. */
  setPaused(paused: boolean): void {
    if (paused === this.paused) return;
    this.paused = paused;
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    if (paused) {
      this.vehicleSound?.silence();
      this.vehicleActive = false;
    }
    this.radioBus?.gain.setTargetAtTime(config.audio.volume.radio * (paused ? 0.4 : 1), t, 0.2);
  }

  applyVolumes(): void {
    if (!this.ctx) return;
    const v = config.audio.volume;
    const t = this.ctx.currentTime;
    this.effects?.gain.setTargetAtTime(v.effects, t, 0.03);
    this.radioBus?.gain.setTargetAtTime(v.radio * (this.paused ? 0.4 : 1), t, 0.03);
    this.applyRunning();
  }

  /** One line for the developer overlay. */
  devLine(): string {
    const c = this.ctx;
    if (!c) return 'Audio        not started (press a key)';
    const radio = this.radio && this.radio.station >= 0 ? this.radio.name(this.radio.station) : 'off';
    const g = this.gearbox;
    return `Audio        ${this.muted ? 'muted' : c.state} · gear ${g.gear < 0 ? 'R' : g.gear} ${Math.round(g.rpm)} rpm · radio ${radio}`;
  }

  // ---- context lifecycle -----------------------------------------------------------------

  private start(): void {
    if (this.ctx) {
      this.applyRunning(); // the browser may have created it suspended
      return;
    }
    let ctx: AudioContext;
    try {
      ctx = new AudioContext({ latencyHint: 'interactive' });
    } catch (err) {
      console.warn('Web Audio is not available:', err);
      this.removeUnlock();
      return;
    }
    this.ctx = ctx;
    const v = config.audio.volume;
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -6;
    limiter.knee.value = 6;
    limiter.ratio.value = 8;
    limiter.attack.value = 0.005;
    limiter.release.value = 0.2;
    limiter.connect(ctx.destination);
    const master = ctx.createGain();
    master.gain.value = this.muted ? 0 : v.master;
    master.connect(limiter);
    this.master = master;
    const effects = ctx.createGain();
    effects.gain.value = v.effects;
    effects.connect(master);
    this.effects = effects;
    const bus = (volume: number, target = effects) => {
      const g = ctx.createGain();
      g.gain.value = volume;
      g.connect(target);
      return g;
    };
    const white = whiteNoise(ctx, 4, 1);
    this.noise = white.buffer;
    this.vehicleSound = new VehicleSound(
      ctx,
      { engine: bus(v.engine), tyres: bus(v.tyres), wind: bus(v.wind) },
      { white, crunch: crunchNoise(ctx, 3, 2), rumble: rumbleNoise(ctx, 3, 3) },
    );
    this.vehicleSound.setSurfaceKeys(this.surfaceKeys);
    this.waterSound = new WaterSound(ctx, bus(v.water), white, rumbleNoise(ctx, 3, 7));
    this.radioBus = bus(v.radio * (this.paused ? 0.4 : 1), master);
    this.radio = new Radio(ctx, this.radioBus, (text) => this.onMessage(this.muted ? `${text} · sound off (N)` : text));
    ctx.addEventListener('statechange', () => {
      if (ctx.state === 'running') this.removeUnlock();
    });
    this.applyRunning();
  }

  private removeUnlock(): void {
    window.removeEventListener('keydown', this.unlock, true);
    window.removeEventListener('pointerdown', this.unlock, true);
  }

  /** Runs the context only while the tab is visible and the sound is on (saves CPU otherwise). */
  private applyRunning(): void {
    const ctx = this.ctx;
    if (!ctx || ctx.state === 'closed') return;
    const run = !document.hidden && !this.muted;
    window.clearTimeout(this.suspendTimer);
    this.master!.gain.setTargetAtTime(run ? config.audio.volume.master : 0, ctx.currentTime, 0.03);
    if (run) {
      if (ctx.state !== 'running') ctx.resume().catch(() => {});
    } else {
      // Fade out first, then suspend.
      this.suspendTimer = window.setTimeout(() => ctx.suspend().catch(() => {}), 200);
    }
  }
}
