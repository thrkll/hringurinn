/**
 * The water surface material, shared by every tile's lakes, rivers and coastal sea and by the sea
 * plane beyond the tiles: a Lambert material (the water body's colour, lit like the terrain, with
 * the atmosphere's haze) with
 *
 * - ripples: a small tileable normal map generated at start-up, sampled at two sizes; on rivers it
 *   flows downhill (the `flow` attribute from the tile worker) with the usual two-phase flow-map
 *   blend, on still water it drifts with the wind;
 * - a reflection of the sky (the sky dome's own colour function, so it follows the time of day
 *   and the weather) that grows towards grazing angles (Schlick's Fresnel term), and a sun glint;
 * - transparency by depth (also from `flow`): the shore fades in over a few centimetres and the
 *   bed shows through shallow water (the tile worker tints it by depth), deep water is nearly
 *   opaque;
 * - whitewater by the steepness of the surface (also from `flow`): foam patches drifting with
 *   the current on rapids, choppier ripples, and on falls a white curtain streaked by the fast
 *   flow, lit along the fall's own slope. Foam is matte: it neither reflects nor lets the bed
 *   show through.
 *
 * `mist` draws the spray over falls (TerrainManager adds the tile worker's mist particles as
 * points): soft sprites rising and drifting with the wind, animated entirely in the shader, lit
 * by the sky and the sun.
 *
 * The reflection is added in display space, before the haze, as the sky dome writes display
 * colours. Tile water writes 1 to the stencil buffer and the sea plane draws only where it is 0,
 * so the sea is never drawn twice.
 */
import * as THREE from 'three';
import { config } from '../config.ts';
import { patchChunks, type Atmosphere } from './Atmosphere.ts';

/** Ripple scales (metres per normal-map repeat): powers of two, so ORIGIN_PERIOD is a multiple. */
const RIPPLE_SCALES = [8, 32];
const ORIGIN_PERIOD = 1024;

export interface WaterMaterials {
  /** Tiles' water (TerrainManager): writes the stencil. */
  tiles: THREE.MeshLambertMaterial;
  /** The sea plane beyond the tiles: draws where the stencil is clear. */
  sea: THREE.MeshLambertMaterial;
  /** Spray over falls (points with aMist = seed, strength). */
  mist: THREE.ShaderMaterial;
  /** Pixel scale of the mist sprites (call on resize). */
  setViewport(heightPx: number, fovDeg: number): void;
  /** Advances the ripples (seconds since start). */
  setTime(seconds: number): void;
  /** Keeps the ripples fixed to the ground when the floating origin moves (grid metres). */
  setOrigin(originX: number, originY: number): void;
}

export function createWaterMaterials(atmosphere: Atmosphere): WaterMaterials {
  const w = config.water.look;
  const sky = (atmosphere.sky.material as THREE.ShaderMaterial).uniforms;
  const uniforms = {
    uTime: { value: 0 },
    uRipple: { value: rippleTexture(128) },
    uOrigin: { value: new THREE.Vector2() },
    uWind: { value: new THREE.Vector2(...w.wind) },
    uRippleStrength: { value: new THREE.Vector2(...w.rippleStrength) },
    // Alpha at the shore and in deep water, and the depth (m) where it is reached.
    uAlpha: { value: new THREE.Vector3(w.shallowAlpha, w.deepAlpha, w.alphaDepth) },
    uReflect: { value: w.reflection },
    // Steepness where rapids and falls begin and are full.
    uWhite: { value: new THREE.Vector4(...w.rapids, ...w.falls) },
    uFoamColour: { value: new THREE.Color().setRGB(w.foamColour[0], w.foamColour[1], w.foamColour[2], THREE.SRGBColorSpace) },
    // Foam pattern size (m) and flow cycle (s).
    uFoam: { value: new THREE.Vector2(w.foamScale, w.foamCycle) },
    uGlint: { value: new THREE.Vector2(w.glint, w.glintPower) },
    // Shared with the sky dome (SkyController updates them).
    uZenith: sky.uZenith,
    uSunColour: sky.uSunColour,
  };
  const make = (stencilFunc: THREE.StencilFunc, stencilZPass: THREE.StencilOp): THREE.MeshLambertMaterial => {
    const m = new THREE.MeshLambertMaterial({ color: new THREE.Color().setRGB(w.colour[0], w.colour[1], w.colour[2], THREE.SRGBColorSpace) });
    m.transparent = true;
    m.depthWrite = false;
    m.stencilWrite = true;
    m.stencilRef = 1;
    m.stencilFunc = stencilFunc;
    m.stencilZPass = stencilZPass;
    m.onBeforeCompile = (shader) => {
      atmosphere.patchShader(shader);
      Object.assign(shader.uniforms, uniforms);
      shader.vertexShader = patchChunks(shader.vertexShader, [
        ['#include <common>', '#include <common>\nattribute vec4 flow;\nvarying vec4 vFlow;'],
        ['#include <beginnormal_vertex>', 'vec3 objectNormal = vec3(0.0, 1.0, 0.0);\nvFlow = flow;'],
      ]);
      shader.fragmentShader = patchChunks(shader.fragmentShader, [
        [
          '#include <common>',
          /* glsl */ `#include <common>
          varying vec4 vFlow;
          uniform float uTime;
          uniform vec4 uWhite;
          uniform vec3 uFoamColour;
          uniform vec2 uFoam;
          float waterWhite;
          uniform sampler2D uRipple;
          uniform vec2 uOrigin;
          uniform vec2 uWind;
          uniform vec2 uRippleStrength;
          uniform vec3 uAlpha;
          uniform float uReflect;
          uniform vec2 uGlint;
          uniform vec3 uZenith;
          uniform vec3 uSunColour;
          vec3 waterN;
          // Ripple slopes (x, z) at ground position p, moved by velocity v over time.
          vec2 ripples(vec2 p, vec2 v) {
            vec2 s = vec2(0.0);
            // Two phases half a cycle apart, each restarting when its weight is zero.
            for (int k = 0; k < 2; k++) {
              float phase = fract(uTime / 4.0 + 0.5 * float(k));
              float weight = 1.0 - abs(2.0 * phase - 1.0);
              vec2 shift = v * (phase - 0.5) * 4.0 + float(k) * vec2(0.37, 0.61) * ${RIPPLE_SCALES[1].toFixed(1)};
              vec2 a = texture2D(uRipple, (p - shift - uWind * uTime) / ${RIPPLE_SCALES[1].toFixed(1)}).xy * 2.0 - 1.0;
              vec2 b = texture2D(uRipple, (p - shift + uWind.yx * uTime * 1.7) / ${RIPPLE_SCALES[0].toFixed(1)}).xy * 2.0 - 1.0;
              s += weight * (a * uRippleStrength.x + b * uRippleStrength.y);
            }
            return s;
          }
          // Foam noise (0–1) at p, carried by velocity v: the same two-phase blend on a short
          // cycle (the shift capped, as fast water would smear the pattern), drawn out into
          // streaks along the flow by two taps a little apart.
          float foamNoise(vec2 p, vec2 v) {
            float speed = length(v);
            vec2 dir = speed > 1e-3 ? v / speed : vec2(0.0);
            vec2 carry = dir * min(speed, 3.0);
            vec2 tap = dir * (0.15 * uFoam.x);
            float s = 0.0;
            for (int k = 0; k < 2; k++) {
              float phase = fract(uTime / uFoam.y + 0.5 * float(k));
              float weight = 1.0 - abs(2.0 * phase - 1.0);
              vec2 q = (p - carry * (phase - 0.5) * uFoam.y) / uFoam.x + float(k) * vec2(0.53, 0.29);
              float big = texture2D(uRipple, q).b + texture2D(uRipple, q - 2.0 * tap / uFoam.x).b;
              // The fine octave turned, so the two repeats never line up.
              s += weight * (0.65 * big / 2.0 + 0.35 * texture2D(uRipple, mat2(0.8, -0.6, 0.6, 0.8) * q * 2.3).b);
            }
            // The blends narrow the noise around 0.5: stretch it back to a full range.
            return clamp(0.5 + (s - 0.5) * 3.4, 0.0, 1.0);
          }`,
        ],
        [
          '#include <normal_fragment_maps>',
          /* glsl */ `#include <normal_fragment_maps>
          {
            vec2 p = vHazeWorld.xz + uOrigin;
            float rapid = smoothstep(uWhite.x, uWhite.y, vFlow.w);
            float fall = smoothstep(uWhite.z, uWhite.w, vFlow.w);
            float dist = distance(vHazeWorld, cameraPosition);
            vec2 slope = ripples(p, vFlow.yz) * (1.0 + 2.5 * rapid);
            // Calmer far away, where the normal map would only shimmer.
            slope *= 1.0 - smoothstep(150.0, 900.0, dist);
            waterN = normalize(vec3(-slope.x, 1.0, -slope.y));
            // Foam: patches on rapids, most of a fall; far away only its average cover.
            float cover = max(0.4 * rapid, 0.85 * fall);
            float pattern = 0.0;
            if (cover > 0.001) pattern = 0.9 * smoothstep(0.8 - cover, 1.4 - cover, foamNoise(p, vFlow.yz));
            waterWhite = clamp(mix(pattern, 0.8 * cover, smoothstep(200.0, 1200.0, dist)) + 0.7 * fall, 0.0, 1.0);
            // A fall is lit along its own slope (the mesh is drawn with an upward normal): it
            // tilts downstream by its steepness.
            float speed = length(vFlow.yz);
            vec2 down = speed > 1e-3 ? vFlow.yz / speed : vec2(0.0);
            vec3 face = normalize(vec3(down.x * vFlow.w, 1.0, down.y * vFlow.w));
            waterN = normalize(mix(waterN, face, fall));
            normal = normalize((viewMatrix * vec4(waterN, 0.0)).xyz);
            diffuseColor.rgb = mix(diffuseColor.rgb, uFoamColour, waterWhite);
          }`,
        ],
        [
          '#include <colorspace_fragment>',
          /* glsl */ `#include <colorspace_fragment>
          {
            vec3 toEye = normalize(cameraPosition - vHazeWorld);
            vec3 r = reflect(-toEye, waterN);
            r.y = abs(r.y);
            vec3 skyCol = mix(hazeColour(r), uZenith, smoothstep(-0.02, 0.55, r.y));
            float fresnel = 0.02 + 0.98 * pow(1.0 - max(dot(waterN, toEye), 0.0), 5.0);
            float wet = 1.0 - waterWhite;
            gl_FragColor.rgb = mix(gl_FragColor.rgb, skyCol, fresnel * uReflect * wet);
            float sunUp = smoothstep(-0.02, 0.06, uSunDir.y);
            gl_FragColor.rgb += uSunColour * uGlint.x * pow(max(dot(r, uSunDir), 0.0), uGlint.y) * sunUp * sunShadow(vHazeWorld) * wet;
            float depth = vFlow.x;
            float alpha = mix(uAlpha.x, uAlpha.y, smoothstep(0.0, uAlpha.z, depth));
            alpha = mix(alpha, 1.0, max(fresnel * uReflect, waterWhite));
            gl_FragColor.a = alpha * smoothstep(0.0, 0.12, depth);
          }`,
        ],
      ]);
    };
    m.fog = false;
    return m;
  };
  const tiles = make(THREE.AlwaysStencilFunc, THREE.ReplaceStencilOp);
  const sea = make(THREE.NotEqualStencilFunc, THREE.KeepStencilOp);
  const mist = createMistMaterial(uniforms.uTime, uniforms.uWind, sky.uZenith, sky.uSunColour, atmosphere.uniforms.uSunDir);
  return {
    tiles,
    sea,
    mist,
    setViewport(heightPx: number, fovDeg: number) {
      mist.uniforms.uScale.value = heightPx / (2 * Math.tan((fovDeg * Math.PI) / 360));
    },
    setTime(seconds: number) {
      uniforms.uTime.value = seconds;
    },
    setOrigin(originX: number, originY: number) {
      const mod = (v: number) => v - Math.floor(v / ORIGIN_PERIOD) * ORIGIN_PERIOD;
      uniforms.uOrigin.value.set(mod(originX), mod(-originY));
    },
  };
}

type Uniform<T> = { value: T };

/** Spray over falls: points rising, spreading and fading over their life, in a loop. */
function createMistMaterial(time: Uniform<number>, wind: Uniform<THREE.Vector2>, zenith: Uniform<THREE.Color>, sunColour: Uniform<THREE.Color>, sunDir: Uniform<THREE.Vector3>): THREE.ShaderMaterial {
  const m = config.water.mist;
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: time,
      uWind: wind,
      uZenith: zenith,
      uSunColour: sunColour,
      uSunDir: sunDir,
      uScale: { value: 600 },
      // Life (s), rise (m), spread (m), size (m).
      uMist: { value: new THREE.Vector4(m.life, m.rise, m.spread, m.size) },
      uMistFade: { value: new THREE.Vector3(m.near, m.far, m.alpha) },
    },
    vertexShader: /* glsl */ `
      attribute vec2 aMist;
      uniform float uTime;
      uniform vec2 uWind;
      uniform float uScale;
      uniform vec4 uMist;
      uniform vec3 uMistFade;
      varying float vAlpha;
      void main() {
        float seed = aMist.x, strength = aMist.y;
        float t = fract(uTime / uMist.x + seed);
        float a = fract(seed * 7.13) * 6.2832;
        float r = uMist.z * (0.25 + t) * (0.3 + 0.7 * fract(seed * 3.71));
        vec3 p = position;
        p.xz += vec2(cos(a), sin(a)) * r + uWind * 3.0 * t * uMist.x;
        p.y += 1.0 + uMist.y * strength * t;
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = uMist.w * (0.35 + t) * (0.5 + 0.5 * strength) * uScale / max(0.1, -mv.z);
        // In and out over the life; gone before the tile's detail level changes.
        vAlpha = sin(3.14159 * t) * strength * uMistFade.z * (1.0 - smoothstep(uMistFade.x, uMistFade.y, -mv.z));
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uZenith;
      uniform vec3 uSunColour;
      uniform vec3 uSunDir;
      varying float vAlpha;
      void main() {
        vec2 d = gl_PointCoord - 0.5;
        float a = exp(-14.0 * dot(d, d)) * smoothstep(0.5, 0.35, length(d)) * vAlpha;
        if (a < 0.003) discard;
        // White spray, lit mostly by the sun, a little by the sky.
        float sunUp = smoothstep(-0.05, 0.1, uSunDir.y);
        vec3 light = mix(uZenith, vec3(1.0), 0.6) * 0.35 + uSunColour * 0.6 * sunUp;
        gl_FragColor = vec4(min(vec3(0.9) * light, vec3(1.0)), a);
      }`,
    transparent: true,
    depthWrite: false,
  });
}

/**
 * A tileable ripple normal map: the slopes (x, z, as 0.5 ± 0.5 in red and green) of a few
 * octaves of periodic value noise, normalised to a full swing, and the noise itself (0–1, blue)
 * for the foam.
 */
function rippleTexture(n: number): THREE.DataTexture {
  const height = new Float32Array(n * n);
  let seed = 1;
  const rand = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296);
  for (const [cells, amp] of [[4, 1], [8, 0.5], [16, 0.25], [32, 0.12]] as const) {
    const lattice = new Float32Array(cells * cells).map(rand);
    const at = (i: number, j: number) => lattice[(j % cells) * cells + (i % cells)];
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const fx = (x / n) * cells, fy = (y / n) * cells;
        const i = Math.floor(fx), j = Math.floor(fy);
        let tx = fx - i, ty = fy - j;
        tx = tx * tx * (3 - 2 * tx);
        ty = ty * ty * (3 - 2 * ty);
        const a = at(i, j) + (at(i + 1, j) - at(i, j)) * tx;
        const b = at(i, j + 1) + (at(i + 1, j + 1) - at(i, j + 1)) * tx;
        height[y * n + x] += amp * (a + (b - a) * ty);
      }
    }
  }
  const sx = new Float32Array(n * n), sz = new Float32Array(n * n);
  let max = 1e-6;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const k = y * n + x;
      sx[k] = height[y * n + ((x + 1) % n)] - height[y * n + ((x + n - 1) % n)];
      sz[k] = height[((y + 1) % n) * n + x] - height[((y + n - 1) % n) * n + x];
      max = Math.max(max, Math.abs(sx[k]), Math.abs(sz[k]));
    }
  }
  let lo = Infinity, hi = -Infinity;
  for (const v of height) {
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  const data = new Uint8Array(n * n * 4);
  for (let k = 0; k < n * n; k++) {
    data[k * 4] = Math.round((0.5 + 0.5 * (sx[k] / max)) * 255);
    data[k * 4 + 1] = Math.round((0.5 + 0.5 * (sz[k] / max)) * 255);
    data[k * 4 + 2] = Math.round(((height[k] - lo) / (hi - lo)) * 255);
    data[k * 4 + 3] = 255;
  }
  const tex = new THREE.DataTexture(data, n, n, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}
