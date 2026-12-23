/**
 * "Hringurinn FM": a generative ambient radio station in Web Audio, loaded with a dynamic import
 * the first time the radio is turned on.
 *
 * Slow pads (two detuned sawtooths per note through a drifting low-pass) walk through a set of
 * D-major chords with a Lydian colour (Dmaj7, Gmaj7, Bm7, Em9, Asus2), about 14 s each, over a
 * soft triangle bass. Above them, bell-like notes (triangle plus an octave sine) from the D-major
 * pentatonic scale play sparse, slowly varying melodies or gentle arpeggios, with a feedback delay,
 * and everything shares a generated reverb. Voices come from fixed pools made when the station
 * starts; a look-ahead scheduler (setInterval, not the render loop) only sets AudioParams.
 */
import { impulseResponse, random } from './buffers.ts';

const ROOT = 146.83; // D3
const hz = (semitones: number) => ROOT * 2 ** (semitones / 12);
const BPM = 70;
const STEP = 60 / BPM / 2; // seconds per eighth note
const STEPS_PER_CHORD = 32;
const LOOKAHEAD = 1.5; // seconds scheduled in advance (background tabs throttle timers to 1 s)
/** D-major pentatonic from D4 to D6, in semitones from D3. */
const SCALE = [12, 14, 16, 19, 21, 24, 26, 28, 31, 33, 36];

interface Chord {
  pad: number[];
  bass: number;
  next: number[];
}

const CHORDS: Chord[] = [
  { pad: [0, 4, 7, 11], bass: -12, next: [1, 2, 3] }, // Dmaj7
  { pad: [5, 9, 12, 16], bass: -7, next: [0, 3, 4] }, // Gmaj7 (#11 in the melody)
  { pad: [-3, 0, 4, 7], bass: -15, next: [1, 3] }, // Bm7
  { pad: [2, 5, 9, 16], bass: -10, next: [4, 1] }, // Em9
  { pad: [-5, 2, 9, 11], bass: -17, next: [0, 2] }, // Asus2 add6
];

let reverbBuffer: AudioBuffer | null = null;

interface Voice {
  oscs: OscillatorNode[];
  gain: GainNode;
  pan: StereoPannerNode;
}

export class AmbientStation {
  private readonly ctx: AudioContext;
  private readonly output: GainNode;
  private readonly oscillators: OscillatorNode[] = [];
  private readonly pads: Voice[] = []; // two sets of four
  private readonly basses: Voice[] = [];
  private readonly bells: Voice[] = [];
  private readonly rand = random(Date.now());
  private timer = 0;
  private nextTime = 0;
  private step = 0;
  private chord = 0;
  private padSet = 0;
  private bell = 0;
  private melody = 4; // index into SCALE
  private mode = 0; // 0 sparse melody, 1 arpeggio, 2 rest
  private stopped = false;

  constructor(ctx: AudioContext, out: AudioNode) {
    this.ctx = ctx;
    this.output = ctx.createGain();
    this.output.gain.value = 0;
    this.output.connect(out);

    // Shared effects.
    const reverb = ctx.createConvolver();
    reverb.buffer = reverbBuffer ??= impulseResponse(ctx, 3.8, 7);
    reverb.connect(this.output);
    const send = this.gain(0.55, reverb);
    const dry = this.gain(0.8, this.output);

    const padBus = ctx.createBiquadFilter();
    padBus.type = 'lowpass';
    padBus.frequency.value = 900;
    padBus.Q.value = 0.4;
    padBus.connect(dry);
    padBus.connect(send);
    const sweep = this.osc('sine', 0.021);
    sweep.connect(this.gain(350, padBus.frequency));

    const bassBus = ctx.createBiquadFilter();
    bassBus.type = 'lowpass';
    bassBus.frequency.value = 300;
    bassBus.connect(dry);

    const bellBus = this.gain(1, dry);
    bellBus.connect(send);
    const delay = ctx.createDelay(2);
    delay.delayTime.value = STEP * 3;
    const feedback = ctx.createBiquadFilter();
    feedback.type = 'lowpass';
    feedback.frequency.value = 2200;
    delay.connect(feedback);
    feedback.connect(this.gain(0.38, delay));
    const echo = this.gain(0.35, this.output);
    echo.connect(send);
    feedback.connect(echo);
    bellBus.connect(delay);

    for (let i = 0; i < 8; i++) {
      const v = this.voice(padBus, ((i % 4) - 1.5) * 0.4);
      for (const detune of [-7, 7]) {
        const o = this.osc('sawtooth', 220);
        o.detune.value = detune;
        o.connect(v.gain);
        v.oscs.push(o);
      }
      this.pads.push(v);
    }
    for (let i = 0; i < 2; i++) {
      const v = this.voice(bassBus, 0);
      const o = this.osc('triangle', 73);
      o.connect(v.gain);
      v.oscs.push(o);
      this.basses.push(v);
    }
    for (let i = 0; i < 8; i++) {
      const v = this.voice(bellBus, 0);
      const a = this.osc('triangle', 440);
      a.connect(v.gain);
      const b = this.osc('sine', 880);
      b.connect(this.gain(0.3, v.gain));
      v.oscs.push(a, b);
      this.bells.push(v);
    }

    this.output.gain.setTargetAtTime(1, ctx.currentTime, 1.2);
    this.nextTime = ctx.currentTime + 0.1;
    this.chord = Math.floor(this.rand() * CHORDS.length);
    this.tick();
    this.timer = window.setInterval(() => this.tick(), 250);
  }

  /** Fades out, then stops and releases all nodes. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    window.clearInterval(this.timer);
    this.output.gain.cancelScheduledValues(this.ctx.currentTime);
    this.output.gain.setTargetAtTime(0, this.ctx.currentTime, 0.3);
    window.setTimeout(() => {
      for (const o of this.oscillators) o.stop();
      this.output.disconnect();
    }, 2500);
  }

  // ---- scheduling ------------------------------------------------------------------------

  private tick(): void {
    const until = this.ctx.currentTime + LOOKAHEAD;
    // After a long stall (e.g. a suspended context), skip ahead instead of catching up.
    if (this.nextTime < this.ctx.currentTime - 1) this.nextTime = this.ctx.currentTime + 0.05;
    while (this.nextTime < until) {
      this.schedule(this.nextTime, this.step);
      this.nextTime += STEP;
      this.step++;
    }
  }

  private schedule(t: number, step: number): void {
    const r = this.rand;
    const inChord = step % STEPS_PER_CHORD;
    if (inChord === 0) {
      if (step > 0) {
        const next = CHORDS[this.chord].next;
        this.chord = next[Math.floor(r() * next.length)];
      }
      this.changeChord(t);
      const m = r();
      this.mode = step === 0 ? 0 : m < 0.55 ? 0 : m < 0.85 ? 1 : 2;
    }
    if (this.mode === 2 || inChord >= STEPS_PER_CHORD - 2) return;

    if (this.mode === 1) {
      // Gentle arpeggio of the chord's notes, an octave or two up, on every other eighth.
      if (step % 2 !== 0) return;
      const pad = CHORDS[this.chord].pad;
      const k = (step / 2) % 8;
      const note = pad[k < 4 ? k : 7 - k] + (pad[0] < 0 ? 24 : 12);
      this.ring(t, hz(note), 0.07, 2.2, ((k % 4) - 1.5) * 0.3);
      return;
    }
    // Sparse melody: a random walk on the pentatonic scale; density drifts over about 80 s.
    const density = 0.1 + 0.22 * (0.5 + 0.5 * Math.sin((t * 2 * Math.PI) / 80));
    const onBeat = step % 2 === 0 ? 1.4 : 0.6;
    if (r() > density * onBeat) return;
    const move = r();
    this.melody += move < 0.35 ? -1 : move < 0.7 ? 1 : move < 0.82 ? -2 : move < 0.94 ? 2 : 0;
    if (this.melody < 1) this.melody = 2;
    if (this.melody > SCALE.length - 2) this.melody = SCALE.length - 3;
    this.ring(t, hz(SCALE[this.melody]), 0.06 + 0.07 * r(), 2.5 + 2 * r(), (r() - 0.5) * 0.9);
  }

  private changeChord(t: number): void {
    const chord = CHORDS[this.chord];
    // Release the sounding set; retune and fade in the other.
    const old = this.padSet * 4;
    this.padSet = 1 - this.padSet;
    const set = this.padSet * 4;
    for (let i = 0; i < 4; i++) {
      this.pads[old + i].gain.gain.setTargetAtTime(0, t, 2.4);
      const v = this.pads[set + i];
      const f = hz(chord.pad[i]);
      for (const o of v.oscs) o.frequency.setValueAtTime(f, t);
      v.gain.gain.setTargetAtTime(0.035, t, 1.8);
    }
    const bassOld = this.basses[this.padSet];
    const bass = this.basses[1 - this.padSet];
    bassOld.gain.gain.setTargetAtTime(0, t, 1.2);
    bass.oscs[0].frequency.setValueAtTime(hz(chord.bass), t);
    bass.gain.gain.setTargetAtTime(0.16, t, 0.8);
  }

  /** Strikes the next bell voice. */
  private ring(t: number, f: number, amp: number, decay: number, pan: number): void {
    const v = this.bells[this.bell];
    this.bell = (this.bell + 1) % this.bells.length;
    const g = v.gain.gain;
    g.cancelScheduledValues(t);
    g.setValueAtTime(0, t);
    g.linearRampToValueAtTime(amp, t + 0.015);
    g.setTargetAtTime(0, t + 0.015, decay / 4);
    v.oscs[0].frequency.setValueAtTime(f, t);
    v.oscs[1].frequency.setValueAtTime(f * 2.003, t);
    v.pan.pan.setValueAtTime(pan, t);
  }

  // ---- node helpers ----------------------------------------------------------------------

  private gain(value: number, to: AudioNode | AudioParam): GainNode {
    const g = this.ctx.createGain();
    g.gain.value = value;
    if (to instanceof AudioNode) g.connect(to);
    else g.connect(to);
    return g;
  }

  private osc(type: OscillatorType, frequency: number): OscillatorNode {
    const o = this.ctx.createOscillator();
    o.type = type;
    o.frequency.value = frequency;
    o.start();
    this.oscillators.push(o);
    return o;
  }

  private voice(to: AudioNode, pan: number): Voice {
    const pn = this.ctx.createStereoPanner();
    pn.pan.value = pan;
    pn.connect(to);
    const g = this.gain(0, pn);
    return { oscs: [], gain: g, pan: pn };
  }
}
