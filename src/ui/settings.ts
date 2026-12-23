/**
 * Player settings, saved in localStorage, and the automatic quality controller.
 *
 * A quality preset (config.ui.presets) sets view distance, LOD factor, pixel ratio cap, ground
 * detail and road level; changing one of those by hand makes the preset "custom". URL parameters
 * (view, lod, dpr, detail, roadlod, rocks, trees, buildings, quality) override the saved values for the session only.
 * No DOM access apart from localStorage and location.
 */
import { cars, config, type CarId } from '../config.ts';
import type { Language } from './i18n.ts';

export type Level = 'low' | 'medium' | 'high';
export type Quality = Level | 'auto' | 'custom';
export const LEVELS: readonly Level[] = ['low', 'medium', 'high'];

export interface Settings {
  car: CarId;
  /** Body colour per car: an id of config.carPaints, or 'original' (missing = original). */
  paints: Partial<Record<CarId, string>>;
  language: Language;
  quality: Quality;
  /** The level Auto chose last (where it starts next time). */
  autoLevel: Level;
  view: number;
  lod: number;
  dpr: number;
  detail: boolean;
  roadlod: number;
  /** Rock and tree drawing radii (m). */
  rocks: number;
  trees: number;
  /** Building drawing radius (m). */
  buildings: number;
  units: 'kmh' | 'mph';
  showHud: boolean;
  showMap: boolean;
  /** 'auto' (real solar time at the region) or a solar hour. */
  timeOfDay: string;
  weather: string;
  /** 'summer' or 'winter' (SkyController). */
  season: string;
  /** Christmas mode: a tree on the roof; turning it on also sets the season to winter. */
  christmas: boolean;
  invertY: boolean;
  /** Cheats: Alt jumps, a click on the large map moves the car there. */
  cheats: boolean;
  /** Mouse-look speed multiplier. */
  mouseSensitivity: number;
  /** Volumes, 0–1: master gain, sound effects (engine, tyres, wind) and radio. */
  volume: number;
  effectsVolume: number;
  radioVolume: number;
}

type Key = keyof Settings;
/** The options a quality preset sets. */
const PRESET_KEYS = ['view', 'lod', 'dpr', 'detail', 'roadlod', 'rocks', 'trees', 'buildings'] as const;

/** Ground detail strength when detail is on (the ?detail= value, else the config default). */
const detailStrength = config.detail.strength > 0 ? config.detail.strength : 0.75;
/** The radio's mix level from config; the radio volume setting scales it. */
const radioMix = config.audio.volume.radio;

function defaults(): Settings {
  const start = config.ui.auto.start;
  return { car: 'polo', paints: {}, language: 'is', quality: 'auto', autoLevel: start, ...config.ui.presets[start], units: 'kmh', showHud: true, showMap: true, timeOfDay: 'auto', weather: 'clear', season: 'summer', christmas: false, invertY: false, cheats: false,
    mouseSensitivity: 1, volume: config.audio.volume.master, effectsVolume: 1, radioVolume: 1 };
}

/** Keeps only saved values of the right type (old or hand-edited storage must not break the game). */
function sanitise(raw: unknown): Partial<Settings> {
  if (!raw || typeof raw !== 'object') return {};
  const ref = defaults() as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k in ref && typeof v === typeof ref[k] && (typeof v !== 'number' || Number.isFinite(v))) out[k] = v;
  }
  const s = out as Partial<Settings>;
  if (s.car !== undefined && !Object.hasOwn(cars, s.car)) delete s.car;
  if (s.quality && !['low', 'medium', 'high', 'auto', 'custom'].includes(s.quality)) delete s.quality;
  if (s.autoLevel && !LEVELS.includes(s.autoLevel)) delete s.autoLevel;
  if (s.units && s.units !== 'kmh' && s.units !== 'mph') delete s.units;
  if (s.language && s.language !== 'is' && s.language !== 'en') delete s.language;
  if (s.season && s.season !== 'summer' && s.season !== 'winter') delete s.season;
  if (s.paints) {
    const paints: Partial<Record<CarId, string>> = {};
    for (const [car, id] of Object.entries(s.paints)) {
      if (Object.hasOwn(cars, car) && typeof id === 'string' && config.carPaints.some((p) => p.id === id)) paints[car as CarId] = id;
    }
    s.paints = paints;
  }
  return s;
}

export class SettingsStore {
  /** The settings in effect (saved values plus URL overrides). */
  readonly values: Settings;
  private readonly saved: Partial<Settings>;
  /** Keys set by URL parameters: not saved, and not changed by presets. */
  private readonly pinned = new Set<Key>();
  /** Whether the terrain shader is compiled with ground detail (decided at start). */
  detailAvailable = true;

  constructor() {
    let raw: unknown = null;
    try {
      raw = JSON.parse(localStorage.getItem(config.ui.storageKey) ?? 'null');
    } catch {
      /* unavailable or corrupt: use the defaults */
    }
    this.saved = sanitise(raw);
    this.values = { ...defaults(), ...this.saved };
    const q = config.ui.quality;
    if (q === 'low' || q === 'medium' || q === 'high' || q === 'auto') {
      this.values.quality = q;
      this.pinned.add('quality');
    }
    const level = this.level;
    if (level) this.applyLevel(level); // custom keeps its saved values

    // URL parameters were parsed into config (src/config.ts); they win over saved settings.
    const params = new URLSearchParams(location.search);
    const fromUrl: Partial<Settings> = {
      view: config.render.renderDistance,
      lod: config.terrain.splitFactor,
      dpr: config.render.maxPixelRatio,
      detail: config.detail.strength > 0,
      roadlod: config.roads.maxLevel,
      rocks: config.rocks.radius,
      trees: config.rocks.trees.radius,
      buildings: config.buildings.radius,
    };
    for (const k of PRESET_KEYS) {
      if (!params.has(k)) continue;
      (this.values as unknown as Record<string, unknown>)[k] = fromUrl[k];
      this.pinned.add(k);
    }
    if (params.has('volume')) {
      this.values.volume = config.audio.volume.master;
      this.pinned.add('volume');
    }
  }

  /** The preset level in effect (null when custom). */
  get level(): Level | null {
    const q = this.values.quality;
    return q === 'auto' ? this.values.autoLevel : q === 'custom' ? null : q;
  }

  isPinned(key: Key): boolean {
    return this.pinned.has(key);
  }

  /**
   * Writes the settings into config before the game starts. Ground detail is compiled into the
   * terrain shader when it is on or may be turned on by Auto; otherwise the shader skips it
   * entirely and turning it on needs a reload.
   */
  applyToConfig(): void {
    const v = this.values;
    config.render.renderDistance = v.view;
    config.terrain.splitFactor = v.lod;
    config.render.maxPixelRatio = v.dpr;
    config.roads.maxLevel = v.roadlod;
    config.rocks.radius = v.rocks;
    config.rocks.trees.radius = v.trees;
    config.buildings.radius = v.buildings;
    this.applyCameraAndSound();
    this.detailAvailable = v.detail || (v.quality === 'auto' && !this.pinned.has('detail'));
    config.detail.strength = this.detailAvailable ? detailStrength : 0;
  }

  /** Writes the camera and volume settings into config (at start and on every change). */
  applyCameraAndSound(): void {
    const v = this.values;
    const orbit = config.camera.orbit as { invertY: boolean; sensitivity?: number };
    orbit.invertY = v.invertY;
    orbit.sensitivity = v.mouseSensitivity;
    const volume = config.audio.volume;
    volume.master = v.volume;
    volume.effects = v.effectsVolume;
    volume.radio = radioMix * v.radioVolume;
  }

  /** Ground detail strength for the current settings (0 = off). */
  get detailStrength(): number {
    return this.values.detail && this.detailAvailable ? detailStrength : 0;
  }

  /** A change made by the player: saved, and it replaces any URL override. */
  set<K extends Key>(key: K, value: Settings[K]): void {
    const v = this.values;
    this.pinned.delete(key);
    v[key] = value;
    this.saved[key] = value;
    if (key === 'quality') {
      const level = this.level;
      if (level) this.applyLevel(level);
      else for (const k of PRESET_KEYS) (this.saved as Record<string, unknown>)[k] = v[k];
    } else if ((PRESET_KEYS as readonly string[]).includes(key) && v.quality !== 'custom') {
      // Hand-tuned: keep the current values and remember them all.
      v.quality = this.saved.quality = 'custom';
      for (const k of PRESET_KEYS) (this.saved as Record<string, unknown>)[k] = v[k];
    }
    this.save();
  }

  /** Auto quality chose a new level. */
  setAutoLevel(level: Level): void {
    this.values.autoLevel = this.saved.autoLevel = level;
    this.applyLevel(level);
    this.save();
  }

  private applyLevel(level: Level): void {
    const p = config.ui.presets[level];
    const v = this.values as unknown as Record<string, unknown>;
    for (const k of PRESET_KEYS) if (!this.pinned.has(k)) v[k] = p[k];
  }

  private save(): void {
    try {
      localStorage.setItem(config.ui.storageKey, JSON.stringify(this.saved));
    } catch {
      /* storage full or disabled: settings last for this session */
    }
  }
}

/**
 * Automatic quality: averages GPU time (or frame time where the browser has no GPU timer) over a
 * window of driving and returns a new level when it should change. Allocation-free.
 */
export class AutoQuality {
  private time = 0;
  private gpuSum = 0;
  private gpuCount = 0;
  private frameSum = 0;
  private frameCount = 0;
  /** Lowest level stepped down from: Auto does not climb back to it (avoids oscillation). */
  private ceiling = LEVELS.length;

  /** Starts a new measurement window (after a change, a pause or loading). */
  reset(): void {
    this.time = this.gpuSum = this.gpuCount = this.frameSum = this.frameCount = 0;
  }

  /** Call once per frame while driving; returns the new level, or null to keep the current one. */
  update(dt: number, gpuMs: number | null, current: Level): Level | null {
    const a = config.ui.auto;
    this.time += dt;
    this.frameSum += dt * 1000;
    this.frameCount++;
    if (gpuMs !== null) {
      this.gpuSum += gpuMs;
      this.gpuCount++;
    }
    if (this.time < a.window) return null;
    const i = LEVELS.indexOf(current);
    const gpu = this.gpuCount ? this.gpuSum / this.gpuCount : null;
    const frame = this.frameSum / this.frameCount;
    this.reset();
    if (i > 0 && (gpu !== null ? gpu > a.downMs : frame > a.frameMsDown)) {
      this.ceiling = Math.min(this.ceiling, i);
      return LEVELS[i - 1];
    }
    if (gpu !== null && gpu < a.upMs && i + 1 < Math.min(LEVELS.length, this.ceiling)) return LEVELS[i + 1];
    return null;
  }
}
