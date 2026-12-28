/** Minimal heads-up display, attribution and the developer overlay (DOM text, updated a few times per second). */
import type { TerrainManifest } from '../terrain/manifest.ts';
import { kmh, onLanguage, surfaceName, tr } from './i18n.ts';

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

  private readonly manifest: TerrainManifest;

  constructor(manifest: TerrainManifest) {
    this.manifest = manifest;
    this.attribution();
    onLanguage(() => {
      this.attribution();
      this.roadText = ''; // the next update writes the surface in the new language
    });
  }

  /**
   * Required by the CC BY 4.0 licences of ÍslandsDEM and the habitat map: credit each source
   * and link its licence.
   */
  private attribution(): void {
    const manifest = this.manifest;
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
    $('attribution').replaceChildren(`${manifest.title} · ${tr('Elevation', 'Hæðargögn')}: `, link(s.attribution, s.url), ', ', link(s.license, s.licenseUrl));
    if (lc) $('attribution').append(` · ${tr('Land cover', 'Vistgerðir')}: `, link(lc.attribution, lc.url), ', ', link(lc.license, lc.licenseUrl));
    const rd = manifest.roads;
    // Bridges, guard rails and markings come from the same agency under the same licence (full
    // credits in the menu).
    const br = rd?.bridges;
    const parts = [tr('Roads', 'Vegir')];
    if (br) parts.push(tr('bridges', 'brýr'));
    if (manifest.rails) parts.push(tr('guard rails', 'vegrið'));
    if (manifest.markings) parts.push(tr('markings', 'yfirborðsmerkingar'));
    const roadsWhat = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} ${tr('and', 'og')} ${parts[parts.length - 1]}` : parts[0];
    if (rd) $('attribution').append(` · ${roadsWhat}: `, link(rd.attribution, rd.url), ` (${rd.downloaded}), `, link(rd.license, rd.licenseUrl));
    for (const src of manifest.surfaces?.sources ?? []) $('attribution').append(` · ${tr('Road surfaces', 'Yfirborð gatna')}: `, link(src.attribution, src.url), ` (${src.license})`);
    const ld = manifest.bareGround?.lidar;
    if (ld) $('attribution').append(` · ${tr('Ground survey', 'Landmæling')}: `, link(ld.attribution, ld.url), ', ', link(ld.license, ld.licenseUrl));
    // Aerial photos read offline for roof colours and trees, one credit per photo.
    const photos = [...(manifest.buildings?.imagery ?? []), ...(manifest.trees?.imagery ?? [])].filter((im, i, all) => all.findIndex((o) => o.attribution === im.attribution) === i);
    for (const im of photos) $('attribution').append(` · ${tr('Roof colours and trees', 'Þakalitir og tré')}: `, link(im.attribution, im.url), ', ', link(im.license, im.licenseUrl));
    // OpenStreetMap layers (streets, bridge spans, buildings, land use, place names, street lamps, rivers,
    // the ground under buildings and woods) share one credit line.
    const streets = rd?.sources?.find((src) => src.url.includes('openstreetmap.org'));
    const spans = br?.sources.find((src) => src.url.includes('openstreetmap.org'));
    const rivers = manifest.water?.sources?.find((src) => src.url.includes('openstreetmap.org'));
    const osm = [streets, spans, manifest.buildings, manifest.ground, manifest.places, manifest.features, rivers, manifest.bareGround, manifest.trees].filter((d) => !!d);
    if (osm.length) {
      const names = [streets ? tr('streets', 'götur') : '', spans ? tr('bridge spans', 'brúarhaf') : '', manifest.buildings ? tr('buildings', 'byggingar') : '', manifest.ground ? tr('land use', 'landnotkun') : '', manifest.places ? tr('place names', 'örnefni') : '', manifest.features ? tr('street lamps', 'ljósastaurar') : '', rivers ? tr('rivers and waterfalls', 'ár og fossar') : '', manifest.bareGround ? tr('ground under buildings and woods', 'land undir byggingum og skógi') : '', manifest.trees ? tr('mapped trees', 'skráð tré') : ''].filter(Boolean);
      const what = names.length > 1 ? `${names.slice(0, -1).join(', ')}${tr(' and ', ' og ')}${names.at(-1)}` : names[0];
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
    const speed = Math.abs(s.speedKmh);
    this.speed.textContent = this.units === 'mph' ? `${Math.round(speed / 1.609344)} mph` : `${Math.round(speed)} ${kmh()}`;
    this.elev.textContent = s.elevation === null ? '–' : `${Math.round(s.elevation)} ${tr('m a.s.l.', 'm y.s.')}`;
    this.pos.textContent = `${dms(s.lat, 'N', 'S')} ${dms(s.lon, tr('E', 'A'), tr('W', 'V'))}`;
    this.pos.title = `${s.lat.toFixed(6)}, ${s.lon.toFixed(6)}`;
    const surface = surfaceName(s.surface);
    const road = s.road === null ? `${tr('off-road', 'utan vegar')} · ${surface}` : `${s.road || tr('unnamed road', 'ónefndur vegur')} · ${surface}`;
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
