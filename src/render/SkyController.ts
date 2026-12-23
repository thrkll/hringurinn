/**
 * Time of day, weather and season: the sun follows its real path for the region's latitude and
 * longitude on the season's day (config.sky.seasons), the light and haze blend between day, golden
 * hour, twilight and night, and the weather dims the sun, thickens the haze and adds rain or snow
 * (one point cloud that wraps around the camera, animated in the vertex shader: no per-frame CPU
 * work). Winter keeps snow on the ground and lowers the grip.
 *
 * "Auto" time is the real solar time at the region (UTC + longitude / 15): in Iceland, a player at
 * 23:00 gets the low midnight-sun light in summer and night in winter.
 */
import * as THREE from 'three';
import { config } from '../config.ts';
import type { Environment } from './Environment.ts';

export type Weather = 'clear' | 'cloudy' | 'fog' | 'rain' | 'snow';
export const weathers: Weather[] = ['clear', 'cloudy', 'fog', 'rain', 'snow'];
export type Season = 'summer' | 'winter';
export const seasons: Season[] = ['summer', 'winter'];

const DEG = Math.PI / 180;

/** Direction towards the sun in scene axes (+x east, +y up, +z south) for a solar hour; returns the elevation (degrees). */
export function sunDirection(solarHour: number, latDeg: number, dayOfYear: number, out: { x: number; y: number; z: number }): number {
  const decl = -23.44 * DEG * Math.cos(((2 * Math.PI) / 365) * (dayOfYear + 10));
  const lat = latDeg * DEG;
  const h = (solarHour - 12) * 15 * DEG;
  const sinE = Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(h);
  const e = Math.asin(Math.max(-1, Math.min(1, sinE)));
  // Azimuth clockwise from north.
  const a = Math.atan2(Math.sin(h), Math.cos(h) * Math.sin(lat) - Math.tan(decl) * Math.cos(lat)) + Math.PI;
  out.x = Math.sin(a) * Math.cos(e);
  out.y = Math.sin(e);
  out.z = -Math.cos(a) * Math.cos(e);
  return e / DEG;
}

/**
 * Clear-sky irradiance on flat ground for a sun `elevationDeg` high (W/m²): the direct beam
 * (Meinel, with the Kasten–Young air mass) and the diffuse sky light (Haurwitz global minus direct).
 */
export function clearSky(elevationDeg: number): { direct: number; diffuse: number } {
  if (elevationDeg <= 0) return { direct: 0, diffuse: 0 };
  const s = Math.sin(elevationDeg * DEG);
  const airMass = 1 / (s + 0.50572 * (elevationDeg + 6.07995) ** -1.6364);
  const beam = 1353 * 0.7 ** (airMass ** 0.678);
  const global = 1098 * s * Math.exp(-0.057 / s);
  // Haurwitz underestimates the sky light very near the horizon: keep at least a quarter diffuse.
  const direct = Math.min(beam * s, global * 0.75);
  return { direct, diffuse: global - direct };
}

type Rgb = readonly number[];
const mix3 = (a: Rgb, b: Rgb, t: number, out: number[]): number[] => {
  for (let i = 0; i < 3; i++) out[i] = a[i] + (b[i] - a[i]) * t;
  return out;
};
const smooth = (e0: number, e1: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

const precipitationVertex = /* glsl */ `
  uniform float uTime;
  uniform vec3 uCam;
  uniform float uBox;
  uniform float uFall;
  uniform vec2 uWind;
  uniform float uSize;
  uniform float uScale;
  varying float vFade;
  void main() {
    vec3 p = position * uBox + vec3(uWind.x * uTime, -uFall * uTime, uWind.y * uTime);
    // Wrap into a box centred on the camera (works across floating-origin shifts too).
    p = mod(p - uCam + 0.5 * uBox, uBox) + uCam - 0.5 * uBox;
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    vFade = 1.0 - smoothstep(0.3 * uBox, 0.5 * uBox, length(p - uCam));
    gl_PointSize = uSize * uScale / max(-mv.z, 0.5);
    gl_Position = projectionMatrix * mv;
  }`;

const precipitationFragment = /* glsl */ `
  uniform float uStreak;
  uniform vec3 uColour;
  uniform float uOpacity;
  varying float vFade;
  void main() {
    vec2 c = gl_PointCoord - 0.5;
    // Rain: a thin vertical streak; snow: a soft dot.
    float a = uStreak > 0.5
      ? (1.0 - smoothstep(0.03, 0.07, abs(c.x))) * (1.0 - smoothstep(0.35, 0.5, abs(c.y)))
      : 1.0 - smoothstep(0.2, 0.5, length(c));
    a *= uOpacity * vFade;
    if (a < 0.01) discard;
    gl_FragColor = vec4(uColour, a);
  }`;

export class SkyController {
  private readonly env: Environment;
  private readonly sun: THREE.DirectionalLight;
  private readonly hemi: THREE.HemisphereLight;
  private readonly skyUniforms: Record<string, THREE.IUniform>;
  private readonly lat: number;
  private readonly lon: number;
  private readonly dir = new THREE.Vector3();
  private readonly tmp = [0, 0, 0];
  private readonly tmp2 = [0, 0, 0];
  private readonly precipitation: THREE.Points;
  private readonly precipitationMaterial: THREE.ShaderMaterial;
  private time = 0;
  private updateTimer = 0;
  /** 'auto' (real solar time) or a fixed solar hour. */
  private hourSetting: 'auto' | number = 'auto';
  weather: Weather = 'clear';
  season: Season = 'summer';
  /** Grip multiplier for the weather and season (wet, snowy or frozen ground). */
  grip = 1;
  /** How wet the ground looks, 0–1 (-1 until the first update: no gradual start). */
  wet = -1;
  /** How much snow has settled, 0–1 (-1 until the first update). */
  snow = -1;
  /** Sun elevation in degrees (for the HUD and tests). */
  elevation = 0;

  constructor(env: Environment, lonDeg: number, latDeg: number) {
    this.env = env;
    this.sun = env.sun;
    this.hemi = env.hemi;
    this.skyUniforms = (env.atmosphere.sky.material as THREE.ShaderMaterial).uniforms;
    this.lat = latDeg;
    this.lon = lonDeg;
    const n = config.sky.precipitation.count;
    const seeds = new Float32Array(n * 3);
    let s = 7;
    for (let i = 0; i < seeds.length; i++) {
      s = (s * 1664525 + 1013904223) >>> 0;
      seeds[i] = s / 4294967296;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(seeds, 3));
    this.precipitationMaterial = new THREE.ShaderMaterial({
      vertexShader: precipitationVertex,
      fragmentShader: precipitationFragment,
      transparent: true,
      depthWrite: false,
      uniforms: {
        uTime: { value: 0 }, uCam: { value: new THREE.Vector3() }, uBox: { value: config.sky.precipitation.box },
        uFall: { value: 8 }, uWind: { value: new THREE.Vector2() }, uSize: { value: 0.6 }, uScale: { value: 600 },
        uStreak: { value: 1 }, uColour: { value: new THREE.Color(1, 1, 1) }, uOpacity: { value: 0.5 },
      },
    });
    this.precipitation = new THREE.Points(g, this.precipitationMaterial);
    this.precipitation.frustumCulled = false;
    this.precipitation.visible = false;
    this.precipitation.name = 'precipitation';
    env.scene.add(this.precipitation);
  }

  /** Time of day ('auto' or a solar hour 0–24), weather and season; applied at once. */
  set(hour: 'auto' | number, weather: Weather, season: Season = 'summer'): void {
    this.hourSetting = hour;
    this.weather = weather;
    if (season !== this.season) this.snow = -1; // the season's snow at once, not settling
    this.season = season;
    const p = config.sky.precipitation;
    const m = this.precipitationMaterial.uniforms;
    const rain = weather === 'rain';
    const snow = weather === 'snow';
    this.precipitation.visible = rain || snow;
    m.uFall.value = rain ? p.rainFall : p.snowFall;
    m.uSize.value = rain ? p.rainLength : p.snowSize;
    m.uStreak.value = rain ? 1 : 0;
    m.uOpacity.value = rain ? p.rainOpacity : p.snowOpacity;
    (m.uWind.value as THREE.Vector2).set(rain ? 1.5 : 1.2, rain ? 0.6 : 0.4);
    this.grip = config.sky.grip[weather] * config.sky.seasons[season].grip;
    this.apply();
  }

  /** The solar hour now: the setting, or the real solar time at the region. */
  solarHour(): number {
    if (this.hourSetting !== 'auto') return this.hourSetting;
    const d = new Date();
    const utc = d.getUTCHours() + d.getUTCMinutes() / 60;
    return (((utc + this.lon / 15) % 24) + 24) % 24;
  }

  update(dt: number, camera: THREE.PerspectiveCamera, viewportHeight: number): void {
    this.time += dt;
    // The ground gets wet quickly in rain and dries slowly after it.
    const w = config.sky.wet;
    const target = w.level[this.weather] ?? 0;
    if (this.wet < 0) this.wet = target;
    else if (this.wet !== target) {
      const rate = dt / (target > this.wet ? w.wetSeconds : w.drySeconds);
      this.wet = target > this.wet ? Math.min(target, this.wet + rate) : Math.max(target, this.wet - rate);
    }
    this.env.atmosphere.uniforms.uWet.value = this.wet;
    // Snow settles over a minute of snowfall and melts more slowly.
    const sn = config.sky.snow;
    const cover = Math.max(this.weather === 'snow' ? sn.cover : 0, config.sky.seasons[this.season].snow);
    if (this.snow < 0) this.snow = cover;
    else if (this.snow !== cover) {
      const rate = dt / (cover > this.snow ? sn.settleSeconds : sn.meltSeconds);
      this.snow = cover > this.snow ? Math.min(cover, this.snow + rate) : Math.max(cover, this.snow - rate);
    }
    this.env.atmosphere.uniforms.uSnow.value = this.snow;
    if (this.precipitation.visible) {
      const m = this.precipitationMaterial.uniforms;
      m.uTime.value = this.time;
      (m.uCam.value as THREE.Vector3).copy(camera.position);
      m.uScale.value = viewportHeight / (2 * Math.tan((camera.fov * DEG) / 2));
    }
    // Real time moves slowly: re-apply the light once a minute.
    if (this.hourSetting === 'auto' && (this.updateTimer += dt) > 60) {
      this.updateTimer = 0;
      this.apply();
    }
  }

  /** Unit vector towards the sun (scene axes), as of the last change. */
  get sunDir(): THREE.Vector3 {
    return this.dir;
  }

  private apply(): void {
    const c = config.sky;
    const a = config.render.atmosphere;
    const e = (this.elevation = sunDirection(this.solarHour(), this.lat, c.seasons[this.season].dayOfYear, this.dir));
    // Night ← twilight ← golden hour ← day, by sun elevation.
    const day = smooth(c.goldenBelow, c.dayAbove, e);
    const lit = smooth(c.nightBelow, c.goldenBelow, e);
    const dusk = smooth(c.darkBelow, c.nightBelow, e); // 0 at night
    const nt = c.night;
    const w = c.weather[this.weather];
    const tw = c.twilight;
    const gd = c.golden;
    const blend = (dayC: Rgb, goldC: Rgb, nightC: Rgb, out: number[]): number[] => {
      mix3(nightC, goldC, lit, this.tmp2);
      return mix3(this.tmp2, dayC, day, out);
    };
    // A sun below the horizon still lights the sky; the light comes from slightly above it.
    this.sun.position.set(this.dir.x, Math.max(this.dir.y, 0.05), this.dir.z);
    (this.env.atmosphere.uniforms.uSunDir.value as THREE.Vector3).set(this.dir.x, this.dir.y, this.dir.z).normalize();
    const sunRgb = blend(c.sunColour, gd.sunColour, tw.sunColour, this.tmp);
    this.sun.color.setRGB(sunRgb[0], sunRgb[1], sunRgb[2], THREE.SRGBColorSpace);
    // Sun and sky light from clear-sky irradiance, scaled so that the reference elevation gives
    // the tuned light of config.render (see config.sky.light).
    const L = c.light, r = config.render;
    const refSin = Math.sin(L.referenceElevation * DEG);
    const ref = clearSky(L.referenceElevation), now = clearSky(e);
    const refTotal = r.sunIntensity * refSin + r.skyLightIntensity;
    const total = now.direct + now.diffuse > 0 ? refTotal * ((now.direct + now.diffuse) / (ref.direct + ref.diffuse)) ** L.adapt : 0;
    const ratio = now.diffuse > 0 ? Math.min(L.maxRatio, L.referenceRatio * ((now.direct / now.diffuse) / (ref.direct / ref.diffuse)) ** L.contrast) : 0;
    const sunFlat = (total * ratio) / (1 + ratio);
    this.sun.intensity = (smooth(L.fadeIn[0], L.fadeIn[1], e) * sunFlat / Math.max(0.02, Math.sin(e * DEG))) * w.sun;
    // Below the horizon and at dusk the sky still glows: twilight, then night.
    const twilightSky = r.skyLightIntensity * (nt.skyLight + (tw.skyLight - nt.skyLight) * dusk);
    this.hemi.intensity = Math.max(total / (1 + ratio), twilightSky) * w.skyLight;
    const haze = blend(a.haze, gd.haze, tw.haze, this.tmp);
    mix3(nt.haze, haze, dusk, haze);
    mix3(haze, w.haze, w.hazeMix * (0.4 + 0.6 * lit) * (0.3 + 0.7 * dusk), haze);
    (this.env.atmosphere.uniforms.uHaze.value as THREE.Vector3).set(haze[0], haze[1], haze[2]);
    this.env.scene.background = (this.env.scene.background as THREE.Color).setRGB(haze[0], haze[1], haze[2], THREE.SRGBColorSpace);
    const sunHaze = blend(a.sunHaze, gd.sunHaze, tw.sunHaze, this.tmp);
    mix3(nt.sunHaze, sunHaze, dusk, sunHaze);
    mix3(sunHaze, w.haze, w.hazeMix * (0.3 + 0.7 * dusk), sunHaze);
    (this.env.atmosphere.uniforms.uSunHaze.value as THREE.Vector3).set(sunHaze[0], sunHaze[1], sunHaze[2]);
    const zenith = blend(a.zenith, gd.zenith, tw.zenith, this.tmp);
    mix3(nt.zenith, zenith, dusk, zenith);
    mix3(zenith, w.haze, w.hazeMix * 0.85 * (0.3 + 0.7 * dusk), zenith);
    (this.skyUniforms.uZenith.value as THREE.Vector3).set(zenith[0], zenith[1], zenith[2]);
    const disc = blend(a.sunDisc, gd.sunDisc, tw.sunDisc, this.tmp);
    (this.skyUniforms.uSunColour.value as THREE.Vector3).set(disc[0] * w.sunDisc, disc[1] * w.sunDisc, disc[2] * w.sunDisc);
    this.env.atmosphere.uniforms.uHazeDensity.value = a.density * w.density;
    // Lights come on at dusk and on dull days; the share of lit windows follows the hour.
    const u = this.env.atmosphere.uniforms;
    u.uLights.value = Math.max(1 - smooth(c.lightsOn[0], c.lightsOn[1], e), c.lightsWeather[this.weather] ?? 0);
    const share = config.buildings.windows.lit.share;
    const hr = this.solarHour(), h0 = Math.floor(hr) % 24;
    u.uLitShare.value = share[h0] + (share[(h0 + 1) % 24] - share[h0]) * (hr - Math.floor(hr));
    const pc = this.precipitationMaterial.uniforms.uColour.value as THREE.Color;
    const bright = (0.55 + 0.45 * lit) * (0.35 + 0.65 * dusk);
    pc.setRGB(bright, bright, bright * 1.03);
  }
}
