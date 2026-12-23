/** Minimal heads-up display, attribution and the developer overlay (DOM text, updated a few times per second). */
import type { TerrainManifest } from '../terrain/manifest.ts';

const $ = (id: string) => document.getElementById(id)!;

export interface HudState {
  speedKmh: number;
  elevation: number | null;
  lon: number;
  lat: number;
  /** Name of the road under the car ('' if unnamed), or null off-road. */
  road: string | null;
  /** Surface under the car (road surface or land-cover material). */
  surface: string;
}

function dms(value: number, pos: string, neg: string): string {
  const a = Math.abs(value);
  const d = Math.floor(a);
  const m = Math.floor((a - d) * 60);
  const s = ((a - d) * 60 - m) * 60;
  return `${d}°${String(m).padStart(2, '0')}′${s.toFixed(1).padStart(4, '0')}″${value >= 0 ? pos : neg}`;
}

export class Hud {
  private readonly speed = $('hud-speed');
  private readonly elev = $('hud-elev');
  private readonly pos = $('hud-pos');
  private readonly road = $('hud-road');
  private roadText = '';
  private readonly dev = $('dev');
  private readonly status = $('status');
  private timer = 0;
  private noticeTime = 0;
  /** Speed display units (a player setting). */
  units: 'kmh' | 'mph' = 'kmh';

  constructor(manifest: TerrainManifest) {
    // Required by the CC BY 4.0 licences of ÍslandsDEM and the habitat map: credit each source
    // and link its licence.
    const s = manifest.source;
    const lc = manifest.landcover;
    const link = (text: string, href: string) => {
      const a = document.createElement('a');
      a.textContent = text;
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener';
      return a;
    };
    $('attribution').replaceChildren(`${manifest.title} · Elevation: `, link(s.attribution, s.url), ', ', link(s.license, s.licenseUrl));
    if (lc) $('attribution').append(' · Land cover: ', link(lc.attribution, lc.url), ', ', link(lc.license, lc.licenseUrl));
    const rd = manifest.roads;
    if (rd) $('attribution').append(' · Roads: ', link(rd.attribution, rd.url), ` (${rd.downloaded}), `, link(rd.license, rd.licenseUrl));
    // OpenStreetMap layers (buildings, place names) share one credit line.
    const osm = [manifest.buildings, manifest.places].filter((d) => !!d);
    if (osm.length) {
      const what = [manifest.buildings ? 'Buildings' : '', manifest.places ? 'place names' : ''].filter(Boolean).join(' and ');
      const d = osm[0]!;
      $('attribution').append(` · ${what[0].toUpperCase()}${what.slice(1)} `, link('© OpenStreetMap contributors', d.url), ', ', link(d.license, d.licenseUrl));
    }
  }

  show(): void {
    $('hud').classList.remove('hidden');
    $('controls').classList.remove('hidden');
  }

  setStatus(text: string | null): void {
    this.noticeTime = 0;
    this.status.textContent = text ?? '';
    this.status.classList.toggle('hidden', text === null);
  }

  /** Shows a short message in the status line, unless a status message is showing. */
  notice(text: string, seconds = 1.2): void {
    if (this.noticeTime <= 0 && !this.status.classList.contains('hidden')) return;
    this.setStatus(text);
    this.noticeTime = seconds;
  }

  get devVisible(): boolean {
    return !this.dev.classList.contains('hidden');
  }

  toggleDev(): void {
    this.dev.classList.toggle('hidden');
  }

  /** Returns true when the HUD should be refreshed (throttled to ~8 Hz to avoid layout churn). */
  tick(dt: number): boolean {
    if (this.noticeTime > 0 && (this.noticeTime -= dt) <= 0) this.setStatus(null);
    this.timer += dt;
    if (this.timer < 0.125) return false;
    this.timer = 0;
    return true;
  }

  update(s: HudState): void {
    const kmh = Math.abs(s.speedKmh);
    this.speed.textContent = this.units === 'mph' ? `${Math.round(kmh / 1.609344)} mph` : `${Math.round(kmh)} km/h`;
    this.elev.textContent = s.elevation === null ? '–' : `${Math.round(s.elevation)} m a.s.l.`;
    this.pos.textContent = `${dms(s.lat, 'N', 'S')} ${dms(s.lon, 'E', 'W')}`;
    this.pos.title = `${s.lat.toFixed(6)}, ${s.lon.toFixed(6)}`;
    const road = s.road === null ? `off-road · ${s.surface}` : `${s.road || 'unnamed road'} · ${s.surface}`;
    if (road !== this.roadText) this.road.textContent = this.roadText = road;
  }

  private readonly healthBar = $('hud-health');
  private healthShown = -1;

  /** Car condition bar (health 0–100). */
  setHealth(health: number): void {
    const h = Math.round(health);
    if (h === this.healthShown) return;
    this.healthShown = h;
    this.healthBar.style.width = `${h}%`;
    this.healthBar.style.backgroundColor = h > 65 ? '#82cfc2' : h > 40 ? '#e0c060' : h > 15 ? '#e08a40' : '#e04a30';
  }

  updateDev(lines: string[]): void {
    this.dev.textContent = lines.join('\n');
  }
}
