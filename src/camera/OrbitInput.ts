/**
 * Mouse and touch input for the driving cameras, as in third-person driving games: with the
 * pointer locked (a click on the view, or Drive/Resume in the menu) mouse movement looks around
 * without a button. Without a lock (refused, or released) dragging with any button or one finger
 * works as a fallback. The wheel zooms. Listens on the canvas only, so HUD and menu elements are
 * unaffected. Movement is accumulated between frames; the active camera reads it and the rig
 * calls `endFrame()`.
 */
import { config } from '../config.ts';

/** Larger single movements are dropped: some browsers report spikes right after locking. */
const MAX_LOCKED_STEP = 250;

export class OrbitInput {
  /** Look movement since the last frame, in radians (sensitivity and inversion applied). */
  dx = 0;
  dy = 0;
  /** Wheel movement since the last frame (pixels; > 0 = zoom out). */
  wheel = 0;
  /** Seconds since the last look or wheel input. */
  idle = Infinity;
  /** While false (free camera, menu) no input is gathered and clicks do not lock the pointer. */
  enabled = true;
  /** Called when the pointer lock ends other than through `releaseLock()` (e.g. Esc). */
  onLockLost: () => void = () => {};
  private readonly dom: HTMLElement;
  private pointer = -1;
  private lastX = 0;
  private lastY = 0;
  private wasLocked = false;
  private releasing = false;

  constructor(dom: HTMLElement) {
    this.dom = dom;
    dom.addEventListener('pointerdown', (e) => {
      if (!this.enabled) return;
      if (!this.locked) this.requestLock();
      if (this.pointer !== -1 || e.button > 2) return;
      this.pointer = e.pointerId;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.idle = 0;
      dom.setPointerCapture(e.pointerId);
    });
    dom.addEventListener('pointermove', (e) => {
      if (!this.enabled) return;
      if (this.locked) {
        if (Math.abs(e.movementX) > MAX_LOCKED_STEP || Math.abs(e.movementY) > MAX_LOCKED_STEP) return;
        this.look(e.movementX, e.movementY, config.camera.orbit.lockedRadiansPerPixel);
      } else if (e.pointerId === this.pointer) {
        this.look(e.clientX - this.lastX, e.clientY - this.lastY, config.camera.orbit.radiansPerPixel);
        this.lastX = e.clientX;
        this.lastY = e.clientY;
      }
    });
    const release = (e: PointerEvent) => {
      if (e.pointerId !== this.pointer) return;
      this.pointer = -1;
      if (dom.hasPointerCapture(e.pointerId)) dom.releasePointerCapture(e.pointerId);
    };
    dom.addEventListener('pointerup', release);
    dom.addEventListener('pointercancel', release);
    dom.addEventListener(
      'wheel',
      (e) => {
        if (!this.enabled) return;
        e.preventDefault();
        this.wheel += e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
        this.idle = 0;
      },
      { passive: false },
    );
    // Right-drag looks around instead of opening the context menu.
    dom.addEventListener('contextmenu', (e) => {
      if (this.enabled) e.preventDefault();
    });
    dom.style.touchAction = 'none';
    document.addEventListener('pointerlockchange', () => {
      const locked = this.locked;
      if (this.wasLocked && !locked && !this.releasing) this.onLockLost();
      if (!locked) this.releasing = false;
      this.wasLocked = locked;
    });
    document.addEventListener('pointerlockerror', () => (this.releasing = false));
  }

  get locked(): boolean {
    return document.pointerLockElement === this.dom;
  }

  /** True while the mouse looks around (locked) or a button or finger is held down. */
  get dragging(): boolean {
    return this.locked || this.pointer !== -1;
  }

  /** Captures the mouse for button-free look (needs a user gesture; refusals are ignored). */
  requestLock(): void {
    if (this.locked || !this.dom.requestPointerLock) return;
    try {
      const p = this.dom.requestPointerLock() as unknown as Promise<void> | undefined;
      p?.catch?.(() => {}); // e.g. requested too soon after Esc: dragging still works
    } catch {
      /* not allowed here: dragging still works */
    }
  }

  /** Shows the cursor again (menus, free camera) without calling `onLockLost`. */
  releaseLock(): void {
    if (!this.locked) return;
    this.releasing = true;
    document.exitPointerLock();
  }

  /** Clears the accumulated movement and advances the idle timer (call once per frame). */
  endFrame(dt: number): void {
    this.dx = this.dy = this.wheel = 0;
    if (this.pointer === -1) this.idle += dt;
  }

  private look(px: number, py: number, radiansPerPixel: number): void {
    const o = config.camera.orbit;
    const k = radiansPerPixel * o.sensitivity;
    this.dx += px * k;
    this.dy += py * k * (o.invertY ? -1 : 1);
    if (px !== 0 || py !== 0) this.idle = 0;
  }
}
