/**
 * The control scheme in one place: the Controls screen and the on-screen hint are built from
 * these lists (README.md mirrors them). Add a row here when adding a key. Text is
 * [English, Icelandic].
 */
import { tr } from './i18n.ts';

type Text = [string, string];

export interface ControlEntry {
  keys: Text;
  action: Text;
  group: Text;
  /** Shown in the short hint at the bottom of the screen while driving. */
  hint?: Text;
}

const same = (keys: string): Text => [keys, keys];
const DRIVING: Text = ['Driving', 'Akstur'];
const CAMERA: Text = ['Camera', 'Myndavél'];
const WORLD: Text = ['World', 'Heimur'];
const SOUND: Text = ['Sound', 'Hljóð'];
const GAME: Text = ['Game', 'Leikur'];
const DEVELOPER: Text = ['Developer', 'Þróun'];
const GAMEPAD: Text = ['Gamepad', 'Leikjafjarstýring'];

export const keyboardControls: ControlEntry[] = [
  { group: DRIVING, keys: same('W / ↑'), action: ['Accelerate', 'Gefa í'], hint: ['W/S drive', 'W/S aka'] },
  { group: DRIVING, keys: same('S / ↓'), action: ['Brake, then reverse', 'Bremsa, svo bakka'] },
  { group: DRIVING, keys: same('A D / ← →'), action: ['Steer', 'Stýra'], hint: ['A/D steer', 'A/D stýra'] },
  { group: DRIVING, keys: same('A D / ← →, W S / ↑ ↓'), action: ['On its side or roof: roll the car over, tip it end over end', 'Á hliðinni eða hvolfi: velta bílnum, steypa honum'] },
  { group: DRIVING, keys: ['Space', 'Bilstöng'], action: ['Handbrake', 'Handbremsa'] },
  { group: DRIVING, keys: same('F'), action: ['Put the car back upright where it is', 'Rétta bílinn við þar sem hann er'] },
  { group: DRIVING, keys: same('H'), action: ['Horn', 'Flauta'], hint: ['H horn', 'H flauta'] },
  { group: DRIVING, keys: same('B'), action: ['Back to the nearest road', 'Aftur á næsta veg'], hint: ['B road', 'B vegur'] },
  { group: DRIVING, keys: same('L'), action: ['Low range on/off (Pajero and Grand Vitara; when stopped)', 'Lágt drif á/af (Pajero og Grand Vitara; kyrrstæður)'] },
  { group: DRIVING, keys: ['Backspace', 'Bakklykill'], action: ['Back to the start point', 'Aftur á upphafsstað'] },
  { group: CAMERA, keys: ['Mouse · wheel', 'Mús · hjól'], action: ['Look around (click the view to capture the mouse; drag works too) · zoom', 'Líta í kringum sig (smelltu á myndina til að grípa músina; einnig má draga) · aðdráttur'] },
  { group: CAMERA, keys: same('V'), action: ['Next camera (chase, hood, drone)', 'Næsta myndavél (á eftir, á húddi, dróni)'], hint: ['V camera', 'V myndavél'] },
  { group: CAMERA, keys: same('M'), action: ['Map: small, large, off', 'Kort: lítið, stórt, af'], hint: ['M map', 'M kort'] },
  { group: CAMERA, keys: same('Alt'), action: ['Cheats on (Settings): jump high; click the large map to go there', 'Svindl á (Stillingar): stökkva hátt; smelltu á stóra kortið til að fara þangað'] },
  { group: WORLD, keys: same('T'), action: ['Time of day: next (real time, morning … midnight sun)', 'Tími dags: næsti (rauntími, morgunn … miðnætursól)'] },
  { group: WORLD, keys: same('Y'), action: ['Weather: next (clear, cloudy, fog, rain, snow)', 'Veður: næsta (heiðskírt, skýjað, þoka, rigning, snjókoma)'] },
  { group: WORLD, keys: same('U'), action: ['Season: summer or winter (snow, short days)', 'Árstíð: sumar eða vetur (snjór, stuttir dagar)'] },
  { group: CAMERA, keys: same('P'), action: ['Photo mode (K or Enter saves a picture)', 'Myndataka (K eða Enter vistar mynd)'], hint: ['P photo', 'P mynd'] },
  { group: CAMERA, keys: same('C'), action: ['Free camera (drag to pan, right-drag to rotate, wheel to zoom)', 'Frjáls myndavél (draga til að færa, hægri-draga til að snúa, hjól fyrir aðdrátt)'] },
  { group: SOUND, keys: same('R'), action: ['Radio on · next station · off after the last', 'Útvarp á · næsta stöð · af eftir þá síðustu'], hint: ['R radio', 'R útvarp'] },
  { group: SOUND, keys: same('Shift+R'), action: ['Radio off', 'Slökkva á útvarpi'] },
  { group: SOUND, keys: same('N'), action: ['Mute (sound on/off)', 'Hljóð á/af'] },
  { group: GAME, keys: same('Esc'), action: ['Pause menu (in menus: back)', 'Hlé og valmynd (í valmynd: til baka)'], hint: ['Esc menu', 'Esc valmynd'] },
  { group: GAME, keys: same('W S / ↑ ↓'), action: ['In menus: move up and down', 'Í valmynd: upp og niður'] },
  { group: GAME, keys: same('A D / ← →'), action: ['In menus: change a value, move along a row', 'Í valmynd: breyta gildi, færa sig eftir röð'] },
  { group: GAME, keys: ['Enter / Space', 'Enter / bilstöng'], action: ['In menus: select', 'Í valmynd: velja'] },
  { group: DEVELOPER, keys: ['F3 or `', 'F3 eða `'], action: ['Developer overlay', 'Þróunarupplýsingar'] },
  { group: DEVELOPER, keys: same('F4'), action: ['Wireframe (shows the LOD tiles)', 'Vírnet (sýnir landslagsreitina)'] },
  { group: DEVELOPER, keys: same('[ / ]'), action: ['Decrease / increase the view distance', 'Minnka / auka sjónlengd'] },
];

/** Gamepad with the standard mapping (Xbox-style layout). */
export const gamepadControls: ControlEntry[] = [
  { group: GAMEPAD, keys: ['Left stick', 'Vinstri pinni'], action: ['Steer', 'Stýra'] },
  { group: GAMEPAD, keys: same('RT'), action: ['Accelerate', 'Gefa í'] },
  { group: GAMEPAD, keys: ['Left stick press', 'Vinstri pinna ýtt inn'], action: ['Horn', 'Flauta'] },
  { group: GAMEPAD, keys: same('LT'), action: ['Brake, then reverse', 'Bremsa, svo bakka'] },
  { group: GAMEPAD, keys: same('A'), action: ['Handbrake (in menus: select)', 'Handbremsa (í valmyndum: velja)'] },
  { group: GAMEPAD, keys: same('B'), action: ['Back (in menus)', 'Til baka (í valmyndum)'] },
  { group: GAMEPAD, keys: same('Y'), action: ['Put the car back upright', 'Rétta bílinn við'] },
  { group: GAMEPAD, keys: same('Back / View'), action: ['Back to the nearest road', 'Aftur á næsta veg'] },
  { group: GAMEPAD, keys: same('X'), action: ['Low range on/off', 'Lágt drif á/af'] },
  { group: GAMEPAD, keys: same('Start'), action: ['Pause menu', 'Hlé og valmynd'] },
  { group: GAMEPAD, keys: ['D-pad', 'Stefnuhnappar'], action: ['Move between menu items, change values', 'Fara á milli atriða, breyta gildum'] },
];

/** The short hint line shown while driving. */
export function controlHint(): string {
  return keyboardControls
    .filter((c) => c.hint)
    .map((c) => tr(...c.hint!))
    .join(' · ');
}
