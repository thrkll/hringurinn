/**
 * Keyboard and gamepad state. Driving uses WASD and the arrow keys, or a gamepad with the
 * standard mapping (left stick steers, RT accelerates, LT brakes and reverses, A handbrake).
 */
import { config } from '../config.ts';
import type { DriveInput } from '../vehicle/VehiclePhysics.ts';

/** Standard-mapping gamepad buttons (https://w3c.github.io/gamepad/#remapping). */
export const PAD = { A: 0, B: 1, X: 2, Y: 3, LB: 4, RB: 5, LT: 6, RT: 7, BACK: 8, START: 9, LS: 10, UP: 12, DOWN: 13, LEFT: 14, RIGHT: 15 } as const;
/** Virtual buttons: the left stick pushed up, down, left, right (for menu navigation). */
const STICK = 16;
const BUTTONS = 20;

/** Typing into a form control (the menu) must keep its default key behaviour. */
function isFormControl(t: EventTarget | null): boolean {
  return t instanceof HTMLInputElement || t instanceof HTMLSelectElement || t instanceof HTMLButtonElement || t instanceof HTMLAnchorElement;
}

export class Input {
  private readonly down = new Set<string>();
  private readonly pressed = new Set<string>();
  private padConnected = false;
  private readonly padValue = new Float32Array(BUTTONS);
  private readonly padDown = new Uint8Array(BUTTONS);
  private readonly padPrev = new Uint8Array(BUTTONS);
  private stickX = 0;

  constructor(target: Window = window) {
    target.addEventListener('keydown', (e) => {
      if ((e.code === 'F3' || e.code.startsWith('Arrow') || e.code === 'Space' || e.altKey) && !isFormControl(e.target)) e.preventDefault();
      if (!e.repeat) this.pressed.add(e.code);
      this.down.add(e.code);
    });
    target.addEventListener('keyup', (e) => {
      if (e.key === 'Alt') e.preventDefault(); // Alt alone would focus the browser's menu bar
      this.down.delete(e.code);
    });
    target.addEventListener('blur', () => this.down.clear());
    target.addEventListener('gamepadconnected', () => (this.padConnected = true));
  }

  isDown(code: string): boolean {
    return this.down.has(code);
  }

  /** True once per key press. Call `endFrame()` after reading. */
  wasPressed(code: string): boolean {
    return this.pressed.has(code);
  }

  endFrame(): void {
    this.pressed.clear();
  }

  /** Reads the first connected gamepad. Call once per frame, before reading pad state. */
  pollGamepad(): void {
    this.padPrev.set(this.padDown);
    if (!this.padConnected) return;
    // getGamepads() returns a fresh array in Chromium: a small, unavoidable allocation, made
    // only once a pad has been connected.
    const pads = navigator.getGamepads();
    let pad: Gamepad | null = null;
    for (let i = 0; i < pads.length && !pad; i++) if (pads[i]?.connected) pad = pads[i];
    if (!pad) {
      this.padValue.fill(0);
      this.padDown.fill(0);
      this.stickX = 0;
      return;
    }
    const b = pad.buttons;
    for (let i = 0; i < STICK; i++) {
      this.padValue[i] = i < b.length ? b[i].value : 0;
      this.padDown[i] = i < b.length && b[i].pressed ? 1 : 0;
    }
    const x = pad.axes.length > 0 ? pad.axes[0] : 0;
    const y = pad.axes.length > 1 ? pad.axes[1] : 0;
    this.stickX = x;
    this.padDown[STICK] = y < -0.6 ? 1 : 0;
    this.padDown[STICK + 1] = y > 0.6 ? 1 : 0;
    this.padDown[STICK + 2] = x < -0.6 ? 1 : 0;
    this.padDown[STICK + 3] = x > 0.6 ? 1 : 0;
  }

  /** True while a gamepad button (PAD.*) is held. */
  padHeld(button: number): boolean {
    return this.padDown[button] === 1;
  }

  /** True on the frame a gamepad button (PAD.*) goes down. */
  padPressed(button: number): boolean {
    return this.padDown[button] === 1 && this.padPrev[button] === 0;
  }

  /** Menu navigation pressed this frame with the d-pad or left stick: -1 up, 1 down, else 0. */
  padVertical(): number {
    return this.padPressed(PAD.UP) || this.padPressed(STICK) ? -1 : this.padPressed(PAD.DOWN) || this.padPressed(STICK + 1) ? 1 : 0;
  }

  /** As padVertical, horizontally: -1 left, 1 right. */
  padHorizontal(): number {
    return this.padPressed(PAD.LEFT) || this.padPressed(STICK + 2) ? -1 : this.padPressed(PAD.RIGHT) || this.padPressed(STICK + 3) ? 1 : 0;
  }

  drive(out: DriveInput): DriveInput {
    const d = this.down;
    out.throttle = d.has('KeyW') || d.has('ArrowUp') ? 1 : 0;
    out.brake = d.has('KeyS') || d.has('ArrowDown') ? 1 : 0;
    out.steer = (d.has('KeyA') || d.has('ArrowLeft') ? 1 : 0) - (d.has('KeyD') || d.has('ArrowRight') ? 1 : 0);
    out.handbrake = d.has('Space');
    if (this.padConnected) {
      // Analog: triggers are pedals (a little dead zone, worn triggers rest slightly above 0);
      // the stick steers with a softer response near the centre. Keys win where both are used.
      const g = config.ui.gamepad;
      const rt = this.padValue[PAD.RT];
      const lt = this.padValue[PAD.LT];
      out.throttle = Math.max(out.throttle, rt > 0.05 ? rt : 0);
      out.brake = Math.max(out.brake, lt > 0.05 ? lt : 0);
      const m = Math.abs(this.stickX);
      if (out.steer === 0 && m > g.deadzone) out.steer = -Math.sign(this.stickX) * ((Math.min(1, m) - g.deadzone) / (1 - g.deadzone)) ** g.steerExponent;
      out.handbrake ||= this.padDown[PAD.A] === 1;
    }
    return out;
  }
}
