/**
 * Languages: Icelandic (the default) and English. Text is written in place as a pair,
 * `tr('Speed', 'Hraði')`, so each string sits next to its translation and nothing is keyed.
 * Screens re-render when the language changes (onLanguage). Data names (land cover, place kinds,
 * drivetrains) are translated by the tables below. The developer overlay stays in English.
 */
export type Language = 'is' | 'en';

/** The choices, each named in its own language. */
export const LANGUAGES: [Language, string][] = [['is', 'Íslenska'], ['en', 'English']];

let current: Language = 'is';
const listeners: (() => void)[] = [];

export function language(): Language {
  return current;
}

export function setLanguage(lang: Language): void {
  current = lang;
  if (typeof document !== 'undefined') {
    document.documentElement.lang = lang;
    translateDom();
  }
  for (const f of listeners) f();
}

/** Called after every language change. */
export function onLanguage(f: () => void): void {
  listeners.push(f);
}

/** The English or the Icelandic text, for the current language. */
export function tr(en: string, is: string): string {
  return current === 'is' ? is : en;
}

/** Static markup (index.html): elements with data-tr="English|Íslenska" (and data-tr-title). */
export function translateDom(root: ParentNode = document): void {
  for (const e of root.querySelectorAll<HTMLElement>('[data-tr]')) {
    const [en, is] = e.dataset.tr!.split('|');
    e.textContent = tr(en, is);
  }
  for (const e of root.querySelectorAll<HTMLElement>('[data-tr-title]')) {
    const [en, is] = e.dataset.trTitle!.split('|');
    e.title = tr(en, is);
  }
}

/** Speed unit text. */
export const kmh = (): string => tr('km/h', 'km/klst');

/** Land-cover materials and road surfaces (names in the manifest and config.surfaces). */
const SURFACES: Record<string, [string, string]> = {
  paved: ['paved', 'malbik'],
  gravel: ['gravel', 'möl'],
  track: ['track', 'slóði'],
  water: ['water', 'vatn'],
  glacier: ['glacier', 'jökull'],
  sand: ['sand', 'sandur'],
  riverbed: ['riverbed', 'áreyrar'],
  rock: ['rock', 'grjót'],
  lava: ['lava', 'hraun'],
  moss: ['moss', 'mosi'],
  heath: ['heath', 'lyngmói'],
  grass: ['grass', 'gras'],
  farmland: ['farmland', 'tún'],
  wetland: ['wetland', 'votlendi'],
  woodland: ['woodland', 'skóglendi'],
  lupine: ['lupine', 'lúpína'],
  geothermal: ['geothermal', 'jarðhitasvæði'],
  urban: ['town', 'þéttbýli'],
  shore: ['shore', 'fjara'],
  default: ['ground', 'jörð'],
};

export function surfaceName(key: string): string {
  const s = SURFACES[key];
  return s ? tr(s[0], s[1]) : key;
}

/** Place kinds (pipeline/places/osm.json names): singular and plural, English then Icelandic. */
const PLACE_KINDS: Record<string, [string, string, string, string]> = {
  town: ['town', 'towns', 'bær', 'bæir'],
  village: ['village', 'villages', 'þorp', 'þorp'],
  peak: ['peak', 'peaks', 'tindur', 'tindar'],
  crater: ['crater', 'craters', 'gígur', 'gígar'],
  waterfall: ['waterfall', 'waterfalls', 'foss', 'fossar'],
  hotspring: ['hot spring', 'hot springs', 'hver', 'hverir'],
  lake: ['lake', 'lakes', 'vatn', 'vötn'],
  viewpoint: ['viewpoint', 'viewpoints', 'útsýnisstaður', 'útsýnisstaðir'],
  sight: ['sight', 'sights', 'áhugaverður staður', 'áhugaverðir staðir'],
  hut: ['mountain hut', 'mountain huts', 'fjallaskáli', 'fjallaskálar'],
  farm: ['farm', 'farms', 'bær', 'bæir'],
  locality: ['', '', '', ''],
};

export function placeKind(name: string, plural = false): string {
  const k = PLACE_KINDS[name];
  if (!k) return name;
  return plural ? tr(k[1], k[3]) : tr(k[0], k[2]);
}

/** Drivetrains (CarSpec.drivetrain). */
export function drivetrainName(d: 'fwd' | 'rwd' | 'awd' | '4x4'): string {
  return {
    fwd: tr('front-wheel drive', 'framhjóladrif'),
    rwd: tr('rear-wheel drive', 'afturhjóladrif'),
    awd: tr('all-wheel drive', 'aldrif'),
    '4x4': tr('4x4 with low range', 'fjórhjóladrif með lágu drifi'),
  }[d];
}
