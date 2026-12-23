/**
 * Atmosphere without post-processing: height-dependent haze that is tinted towards the sun, and
 * a sky dome that uses the same colour function, so distant terrain dissolves seamlessly into
 * the sky in every direction.
 *
 * The haze replaces Three.js fog in the materials it is applied to (terrain, water). It is mixed
 * in after tone mapping, in display (sRGB) space, like Three.js fog; the sky writes display
 * colours directly. Colours in config.render.atmosphere are therefore sRGB values.
 *
 * Haze amount: the optical depth along the view ray through air whose density falls off
 * exponentially with height (thicker in valleys and over the sea, thinner on mountain tops),
 * forced to 1 just before the view distance so that tiles never pop in at the horizon.
 */
import * as THREE from 'three';
import { config } from '../config.ts';

const GLSL_UNIFORMS = /* glsl */ `
uniform vec3 uHaze;
uniform vec3 uSunHaze;
uniform vec3 uSunDir;
uniform float uHazeDensity;
uniform float uHazeFalloff;
uniform float uViewDistance;
uniform float uWet;
uniform vec3 uWetRoad;
uniform float uWetGround;
uniform float uSnow;
uniform vec3 uSnowColour;
uniform float uLights;
uniform float uLitShare;
`;

const GLSL_FUNCTIONS = /* glsl */ `
vec3 hazeColour(vec3 dir) {
  float s = max(dot(dir, uSunDir), 0.0);
  return mix(uHaze, uSunHaze, 0.75 * pow(s, 5.0));
}

float hazeAmount(float cameraY, vec3 dir, float dist) {
  // Integral of density(h) = uHazeDensity * exp(-uHazeFalloff * h) along the ray.
  float b = uHazeFalloff;
  float start = uHazeDensity * exp(-b * clamp(cameraY, -200.0, 8000.0));
  float dy = dir.y * dist;
  float optical = abs(b * dy) > 1e-3 ? start * (1.0 - exp(-b * dy)) / (b * dir.y) : start * dist;
  float haze = 1.0 - exp(-optical);
  return max(haze, smoothstep(0.72 * uViewDistance, uViewDistance, dist));
}
`;

/** The haze uniforms and functions, for custom shaders that share Atmosphere.uniforms. */
export const HAZE_GLSL = () => `${GLSL_UNIFORMS}\n${GLSL_FUNCTIONS}`;

/** Terrain sun shadows (SunShadow): 0–1 sunlight at a world position, 1 outside the grid. */
const GLSL_SHADOW = /* glsl */ `
uniform sampler2D uSunShadow;
uniform vec4 uShadowRect;
float sunShadow(vec3 w) {
  if (uShadowRect.w < 0.5) return 1.0;
  vec2 uv = (w.xz - uShadowRect.xy) * uShadowRect.z;
  float edge = min(min(uv.x, uv.y), min(1.0 - uv.x, 1.0 - uv.y));
  if (edge <= 0.0) return 1.0;
  return mix(1.0, texture2D(uSunShadow, uv).r, smoothstep(0.0, 0.06, edge));
}
`;

/**
 * Night light (StreetLights, App): street-lamp pools from a top-down light map around the camera
 * (rgb light, a = 1000 + the lamps' base height) and the car's headlight cone. Irradiance at
 * world position w with view-space normal n; nothing by day.
 */
const GLSL_NIGHT = /* glsl */ `
uniform sampler2D uLampMap;
uniform vec4 uLampRect;
uniform vec3 uHeadPos;
uniform vec3 uHeadDir;
uniform vec3 uHeadColour;
uniform vec4 uHeadCone; // cos inner, cos outer, range to half strength, reach (m)
vec3 nightLight(vec3 w, vec3 n) {
  vec3 light = vec3(0.0);
  if (uLights <= 0.0) return light;
  if (uLampRect.w > 0.5) {
    vec2 uv = (w.xz - uLampRect.xy) * uLampRect.z;
    if (uv.x > 0.0 && uv.y > 0.0 && uv.x < 1.0 && uv.y < 1.0) {
      vec4 m = texture2D(uLampMap, uv);
      // Lamps light what is below their heads, not roofs high above or a valley far below.
      float above = w.y - (m.a - 1000.0);
      float k = (1.0 - smoothstep(8.0, 14.0, above)) * smoothstep(-8.0, -3.0, above);
      vec3 upV = (viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz;
      // Overlapping pools saturate softly (dense town streets), as the eye adapts.
      light += m.rgb / (1.0 + 0.4 * m.r) * k * (0.25 + 0.75 * max(dot(n, upV), 0.0));
    }
  }
  vec3 d = w - uHeadPos;
  float dist = length(d);
  if (dist < uHeadCone.w && dist > 0.3) {
    vec3 l = d / dist;
    float cone = smoothstep(uHeadCone.y, uHeadCone.x, dot(l, uHeadDir));
    float fall = (1.0 - smoothstep(0.6 * uHeadCone.w, uHeadCone.w, dist)) / (1.0 + dist * dist / (uHeadCone.z * uHeadCone.z));
    vec3 lv = (viewMatrix * vec4(l, 0.0)).xyz;
    light += uHeadColour * cone * fall * max(dot(n, -lv), 0.0);
  }
  return light * uLights;
}
`;

/** The directional light loop with the sun scaled by `sunLit` (set before it). */
const LIGHTS_WITH_SHADOW = (() => {
  const call = 'getDirectionalLightInfo( directionalLight, directLight );';
  const chunk = THREE.ShaderChunk.lights_fragment_begin;
  if (!chunk.includes(call)) throw new Error('Shader patch failed: directional light call not found in lights_fragment_begin');
  return `float sunLit = sunShadow(vHazeWorld);\n${chunk.replace(call, `${call}\n\t\tdirectLight.color *= sunLit;`)}`;
})();

/**
 * Replaces Three.js shader chunk includes. Throws if one is missing, so that a Three.js upgrade
 * that renames a chunk fails loudly instead of silently dropping the haze or the detail.
 */
export function patchChunks(source: string, patches: [include: string, replacement: string][]): string {
  for (const [include, replacement] of patches) {
    if (!source.includes(include)) throw new Error(`Shader patch failed: ${include} not found`);
    source = source.replace(include, () => replacement);
  }
  return source;
}

function blackPixel(): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1, THREE.RGBAFormat);
  t.needsUpdate = true;
  return t;
}

function whitePixel(): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array([255]), 1, 1, THREE.RedFormat);
  t.needsUpdate = true;
  return t;
}

const srgb = (c: readonly number[]) => new THREE.Vector3(c[0], c[1], c[2]);

/**
 * Settled snow (the shared `uSnow` uniform, SkyController) on surfaces that face up: full cover
 * above `upFull` (cosine of the slope), none below `upBare`. Call after patchShader.
 */
export function patchSnow(shader: THREE.WebGLProgramParametersWithUniforms, upBare: number, upFull: number): void {
  shader.fragmentShader = patchChunks(shader.fragmentShader, [
    [
      '#include <emissivemap_fragment>',
      /* glsl */ `#include <emissivemap_fragment>
      {
        // normal is in view space here
        float up = dot(normal, normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz));
        diffuseColor.rgb = mix(diffuseColor.rgb, uSnowColour, uSnow * smoothstep(${upBare.toFixed(3)}, ${upFull.toFixed(3)}, up));
      }`,
    ],
  ]);
}

export class Atmosphere {
  /** Shared by every material the haze is applied to (and the sky). */
  readonly uniforms = {
    uHaze: { value: srgb(config.render.atmosphere.haze) },
    uSunHaze: { value: srgb(config.render.atmosphere.sunHaze) },
    uSunDir: { value: new THREE.Vector3(...config.render.sunDirection).normalize() },
    uHazeDensity: { value: config.render.atmosphere.density },
    uHazeFalloff: { value: 1 / config.render.atmosphere.heightScale },
    uViewDistance: { value: config.render.renderDistance },
    /** How wet the ground is, 0–1 (SkyController): darker roads and ground after rain. */
    uWet: { value: 0 },
    uWetRoad: { value: srgb(config.sky.wet.road) },
    uWetGround: { value: config.sky.wet.ground },
    /** Settled snow, 0–1 (SkyController): whitens ground that faces up, roads less. */
    uSnow: { value: 0 },
    uSnowColour: { value: srgb(config.sky.snow.colour) },
    /** Terrain sun shadows (SunShadow sets both; inactive until then). */
    uSunShadow: { value: whitePixel() as THREE.Texture },
    uShadowRect: { value: new THREE.Vector4(0, 0, 1, 0) },
    /** Artificial light, 0 (day) to 1 (night), and the share of windows lit now (SkyController). */
    uLights: { value: 0 },
    uLitShare: { value: 0 },
    /** Street-lamp light map (StreetLights sets both; inactive until then). */
    uLampMap: { value: blackPixel() as THREE.Texture },
    uLampRect: { value: new THREE.Vector4(0, 0, 1, 0) },
    // Town ground map (GroundMap): lawn, paved, gravel weights and contact shade; rect x0, z0, 1 / size, on.
    uGroundMap: { value: blackPixel() as THREE.Texture },
    uGroundRect: { value: new THREE.Vector4(0, 0, 1, 0) },
    // The same map's corner in grid metres (exact: snapped to whole texels), for patterns fixed to the ground.
    uGroundGrid: { value: new THREE.Vector2() },
    /** Headlights (App, each frame): position, unit direction, colour × intensity (0 = off), cone. */
    uHeadPos: { value: new THREE.Vector3() },
    uHeadDir: { value: new THREE.Vector3(0, 0, -1) },
    uHeadColour: { value: new THREE.Vector3() },
    uHeadCone: { value: new THREE.Vector4(0.96, 0.84, 22, 90) },
  };
  readonly sky: THREE.Mesh;

  constructor() {
    this.sky = this.createSky();
  }

  setViewDistance(distance: number): void {
    this.uniforms.uViewDistance.value = distance;
    this.sky.scale.setScalar(distance * 1.1);
  }

  /**
   * Replaces the fog of a built-in material (Lambert) with the haze. The material's own fog is
   * switched off: the haze does not depend on scene.fog.
   */
  applyTo(material: THREE.MeshLambertMaterial): void {
    material.onBeforeCompile = (shader) => this.patchShader(shader);
    material.fog = false;
    material.needsUpdate = true;
  }

  /**
   * The shader patch behind applyTo(), for materials that add patches of their own. Declares
   * `vHazeWorld` (world position) in both shader stages.
   *
   * The new varying and the vertex colours use centroid interpolation: with MSAA, a pixel that a
   * thin triangle only partly covers is shaded at the pixel centre, which can lie outside the
   * triangle, and plain varyings are then extrapolated. On distant, nearly edge-on terrain
   * triangles that leaves single unhazed (dark) pixels along ridges.
   */
  patchShader(shader: THREE.WebGLProgramParametersWithUniforms): void {
    const centroid = (chunk: string) => chunk.replace(/\bvarying /g, 'centroid varying ');
    Object.assign(shader.uniforms, this.uniforms);
    shader.vertexShader = patchChunks(shader.vertexShader, [
      ['#include <color_pars_vertex>', centroid(THREE.ShaderChunk.color_pars_vertex)],
      ['#include <fog_pars_vertex>', 'centroid varying vec3 vHazeWorld;'],
      ['#include <fog_vertex>', 'vHazeWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;'],
    ]);
    shader.fragmentShader = patchChunks(shader.fragmentShader, [
      ['#include <color_pars_fragment>', centroid(THREE.ShaderChunk.color_pars_fragment)],
      ['#include <fog_pars_fragment>', `centroid varying vec3 vHazeWorld;\n${GLSL_UNIFORMS}\n${GLSL_FUNCTIONS}\n${GLSL_SHADOW}\n${GLSL_NIGHT}`],
      ['#include <lights_fragment_begin>', LIGHTS_WITH_SHADOW],
      ['#include <lights_fragment_end>', '#include <lights_fragment_end>\nreflectedLight.directDiffuse += BRDF_Lambert(diffuseColor.rgb) * nightLight(vHazeWorld, normal);'],
      [
        '#include <fog_fragment>',
        /* glsl */ `{
          vec3 ray = vHazeWorld - cameraPosition;
          float dist = length(ray);
          vec3 dir = ray / max(dist, 1e-3);
          gl_FragColor.rgb = mix(gl_FragColor.rgb, hazeColour(dir), hazeAmount(cameraPosition.y, dir, dist));
        }`,
      ],
    ]);
  }

  /** Sky dome centred on the camera: zenith gradient over the horizon haze, sun disc and glow. */
  private createSky(): THREE.Mesh {
    const a = config.render.atmosphere;
    const material = new THREE.ShaderMaterial({
      uniforms: {
        ...this.uniforms,
        uZenith: { value: srgb(a.zenith) },
        uSunColour: { value: srgb(a.sunDisc) },
      },
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = position; // unit sphere, centred on the camera
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        varying vec3 vDir;
        uniform vec3 uZenith;
        uniform vec3 uSunColour;
        ${GLSL_UNIFORMS}
        ${GLSL_FUNCTIONS}
        void main() {
          vec3 dir = normalize(vDir);
          // Smooth from the horizon (no kink where the haze below meets the gradient above).
          vec3 colour = mix(hazeColour(dir), uZenith, smoothstep(-0.02, 0.55, dir.y));
          float s = dot(dir, uSunDir);
          float disc = smoothstep(0.99955, 0.99975, s);
          float glow = pow(max(s, 0.0), 300.0) * 0.5 + pow(max(s, 0.0), 24.0) * 0.12;
          colour += uSunColour * (disc + glow);
          gl_FragColor = vec4(min(colour, vec3(1.0)), 1.0);
        }`,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    });
    const sky = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), material);
    sky.scale.setScalar(config.render.renderDistance * 1.1);
    sky.renderOrder = -1;
    sky.frustumCulled = false;
    sky.name = 'sky';
    return sky;
  }
}
