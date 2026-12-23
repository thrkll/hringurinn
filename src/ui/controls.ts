/**
 * The control scheme in one place: the Controls screen and the on-screen hint are built from
 * these lists (README.md mirrors them). Add a row here when adding a key.
 */

export interface ControlEntry {
  keys: string;
  action: string;
  group: string;
  /** Shown in the short hint at the bottom of the screen while driving. */
  hint?: string;
}

export const keyboardControls: ControlEntry[] = [
  { group: 'Driving', keys: 'W / ↑', action: 'Accelerate', hint: 'W/S drive' },
  { group: 'Driving', keys: 'S / ↓', action: 'Brake, then reverse' },
  { group: 'Driving', keys: 'A D / ← →', action: 'Steer', hint: 'A/D steer' },
  { group: 'Driving', keys: 'Space', action: 'Handbrake' },
  { group: 'Driving', keys: 'F', action: 'Put the car back upright where it is' },
  { group: 'Driving', keys: 'B', action: 'Back to the nearest road', hint: 'B road' },
  { group: 'Driving', keys: 'L', action: 'Low range on/off (Pajero and Grand Vitara; when stopped)' },
  { group: 'Driving', keys: 'Backspace', action: 'Back to the start point' },
  { group: 'Camera', keys: 'Mouse · wheel', action: 'Look around (click the view to capture the mouse; drag works too) · zoom' },
  { group: 'Camera', keys: 'V', action: 'Next camera (chase, hood, drone)', hint: 'V camera' },
  { group: 'Camera', keys: 'M', action: 'Map on/off', hint: 'M map' },
  { group: 'World', keys: 'T', action: 'Time of day: next (real time, morning … midnight sun)' },
  { group: 'World', keys: 'Y', action: 'Weather: next (clear, cloudy, fog, rain, snow)' },
  { group: 'Camera', keys: 'P', action: 'Photo mode (K or Enter saves a picture)', hint: 'P photo' },
  { group: 'Camera', keys: 'C', action: 'Free camera (drag to pan, right-drag to rotate, wheel to zoom)' },
  { group: 'Sound', keys: 'R', action: 'Radio on · next station · off after the last', hint: 'R radio' },
  { group: 'Sound', keys: 'Shift+R', action: 'Radio off' },
  { group: 'Sound', keys: 'N', action: 'Mute (sound on/off)' },
  { group: 'Game', keys: 'Esc', action: 'Pause menu', hint: 'Esc menu' },
  { group: 'Developer', keys: 'F3 or `', action: 'Developer overlay' },
  { group: 'Developer', keys: 'F4', action: 'Wireframe (shows the LOD tiles)' },
  { group: 'Developer', keys: '[ / ]', action: 'Decrease / increase the view distance' },
];

/** Gamepad with the standard mapping (Xbox-style layout). */
export const gamepadControls: ControlEntry[] = [
  { group: 'Gamepad', keys: 'Left stick', action: 'Steer' },
  { group: 'Gamepad', keys: 'RT', action: 'Accelerate' },
  { group: 'Gamepad', keys: 'LT', action: 'Brake, then reverse' },
  { group: 'Gamepad', keys: 'A', action: 'Handbrake (in menus: select)' },
  { group: 'Gamepad', keys: 'B', action: 'Back (in menus)' },
  { group: 'Gamepad', keys: 'Y', action: 'Put the car back upright' },
  { group: 'Gamepad', keys: 'Back / View', action: 'Back to the nearest road' },
  { group: 'Gamepad', keys: 'X', action: 'Low range on/off' },
  { group: 'Gamepad', keys: 'Start', action: 'Pause menu' },
  { group: 'Gamepad', keys: 'D-pad', action: 'Move between menu items, change values' },
];

/** The short hint line shown while driving. */
export function controlHint(): string {
  return keyboardControls
    .filter((c) => c.hint)
    .map((c) => c.hint)
    .join(' · ');
}
