/**
 * The shared terrain material: Lambert with vertex colours (land cover, computed in the tile
 * worker), the atmosphere's haze, and ground detail near the camera.
 *
 * Detail: one small tileable texture whose four channels are greyscale patterns (clumps, grain,
 * crags, streaks; see pipeline/build_detail_textures.py). Each vertex carries a weight per
 * channel (the `detail` attribute, blended from the land-cover materials in the worker). The
 * fragment shader samples the texture twice, at two sizes and rotated against each other so the
 * repetition is hard to see, and modulates the brightness of the vertex colour. The patterns
 * average to 0.5, so their mipmaps fade to "no change" at a distance; each layer also fades out
 * explicitly (the small one within ~150 m, the large one by detail.fadeEnd).
 */
import * as THREE from 'three';
import { config } from '../config.ts';
import { patchChunks, type Atmosphere } from './Atmosphere.ts';

export function createTerrainMaterial(atmosphere: Atmosphere, renderer: THREE.WebGLRenderer): THREE.MeshLambertMaterial {
  const d = config.detail;
  // Neutral placeholder until the texture has loaded (0.5 in every channel = no change).
  const placeholder = new THREE.DataTexture(new Uint8Array([128, 128, 128, 128]), 1, 1);
  placeholder.needsUpdate = true;
  const uniforms = {
    uDetail: { value: placeholder as THREE.Texture },
    uDetailScales: { value: new THREE.Vector2(1 / d.scales[0], 1 / d.scales[1]) },
    uDetailStrength: { value: d.strength },
    uDetailFade: { value: new THREE.Vector4(d.smallFade[0], d.smallFade[1], d.fadeStart, d.fadeEnd) },
    // Pattern phases of the scene origin (see setDetailOrigin), so the floating origin does not
    // move the patterns: small layer (xy), large layer (zw), anti-tiling lookup (uDetailPhase2).
    uDetailPhase: { value: new THREE.Vector4() },
    uDetailPhase2: { value: new THREE.Vector2() },
    // Relief: gradients of the clumps and crags patterns (see makeGradientTexture).
    uDetailGrad: { value: placeholder as THREE.Texture },
    // x, y: metres of relief for a full swing of clumps and crags; z: gradient decode range; w: small-layer share.
    uBump: { value: new THREE.Vector4(d.bump * d.bumpChannels[0], d.bump * d.bumpChannels[1], 0, d.bumpSmall) },
  };
  if (d.strength > 0) {
    loadDetailTexture(new URL(d.url, document.baseURI).href, d.size, renderer)
      .then(([tex, grad, range]) => {
        uniforms.uDetail.value = tex;
        uniforms.uDetailGrad.value = grad;
        uniforms.uBump.value.z = 2 * range;
      })
      .catch((err) => console.warn(`Ground detail texture unavailable: ${err}`));
  }

  const material = new THREE.MeshLambertMaterial({ vertexColors: true });
  material.onBeforeCompile = (shader) => {
    atmosphere.patchShader(shader); // declares vHazeWorld (world position)
    // Wet ground after rain (SkyController), darker; also without detail.
    shader.fragmentShader = patchChunks(shader.fragmentShader, [
      [
        '#include <emissivemap_fragment>',
        /* glsl */ `#include <emissivemap_fragment>
        diffuseColor.rgb *= mix(1.0, uWetGround, uWet);
        // Settled snow on ground that faces up (normal is in view space here); steep slopes stay bare.
        float snowUp = dot(normal, normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz));
        diffuseColor.rgb = mix(diffuseColor.rgb, uSnowColour, uSnow * smoothstep(0.72, 0.92, snowUp));`,
      ],
    ]);
    if (d.strength <= 0) return; // detail off (low quality): no extra shader work
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = patchChunks(shader.vertexShader, [
      ['#include <common>', '#include <common>\nattribute vec4 detail;\ncentroid varying vec4 vDetail;'],
      ['#include <color_vertex>', '#include <color_vertex>\nvDetail = detail;'],
    ]);
    shader.fragmentShader = patchChunks(shader.fragmentShader, [
      [
        '#include <common>',
        /* glsl */ `#include <common>
        centroid varying vec4 vDetail;
        uniform sampler2D uDetail;
        uniform vec2 uDetailScales;
        uniform float uDetailStrength;
        uniform vec4 uDetailFade; // small layer: x..y, large layer: z..w
        uniform vec4 uDetailPhase;
        uniform vec2 uDetailPhase2;
        uniform sampler2D uDetailGrad;
        uniform vec4 uBump;`,
      ],
      [
        '#include <color_fragment>',
        /* glsl */ `#include <color_fragment>
        vec2 detailSlope = vec2(0.0); // relief: d(height)/dx, d(height)/dz in metres per metre
        {
          vec2 p = vHazeWorld.xz;
          float dist = length(vHazeWorld - cameraPosition);
          // Gradients are taken outside the branch (they are undefined in divergent control flow).
          vec2 uvS = p * uDetailScales.x + uDetailPhase.xy;
          vec2 sx = dFdx(uvS);
          vec2 sy = dFdy(uvS);
          vec2 uv = mat2(0.8, -0.6, 0.6, 0.8) * p * uDetailScales.y + uDetailPhase.zw;
          vec2 gx = dFdx(uv);
          vec2 gy = dFdy(uv);
          vec4 t = vec4(0.0);
          if (dist < uDetailFade.w) { // distant pixels skip the texture reads
            // Large layer, rotated, with anti-tiling (Quilez, "texture repetition", technique 3):
            // a smooth low-frequency value (a coarse mip of the same texture) selects random
            // offsets, and neighbouring offsets are blended, so no two areas repeat exactly.
            float k = textureLod(uDetail, p * (1.0 / 260.0) + uDetailPhase2, 4.0).r * 16.0;
            float ki = floor(k);
            vec4 ca = textureGrad(uDetail, uv + sin(vec2(3.0, 7.0) * ki), gx, gy);
            vec4 cb = textureGrad(uDetail, uv + sin(vec2(3.0, 7.0) * (ki + 1.0)), gx, gy);
            float blend = smoothstep(0.2, 0.8, fract(k) - 0.1 * dot(ca - cb, vec4(1.0)));
            vec4 large = mix(ca, cb, blend);
            float fadeL = 1.0 - smoothstep(uDetailFade.z, uDetailFade.w, dist);
            t = (large - 0.5) * fadeL;
            // Relief from the gradient texture, with the same offsets and blend as the colour.
            // Texture space is rotated against the ground: world gradient = transpose(R) * uv gradient.
            vec2 bw = uBump.xy * vDetail.xz * uBump.z;
            vec4 g = mix(textureGrad(uDetailGrad, uv + sin(vec2(3.0, 7.0) * ki), gx, gy),
                         textureGrad(uDetailGrad, uv + sin(vec2(3.0, 7.0) * (ki + 1.0)), gx, gy), blend) - 0.5;
            detailSlope = mat2(0.8, 0.6, -0.6, 0.8) * (g.xy * bw.x + g.zw * bw.y) * (uDetailScales.y * fadeL);
            // Small layer: fades out early, beyond ~100 m its repetition would show as a grid.
            if (dist < uDetailFade.y) {
              float fadeS = 1.0 - smoothstep(uDetailFade.x, uDetailFade.y, dist);
              t += (textureGrad(uDetail, uvS, sx, sy) - 0.5) * fadeS;
              vec4 gs = textureGrad(uDetailGrad, uvS, sx, sy) - 0.5;
              detailSlope += (gs.xy * bw.x + gs.zw * bw.y) * (uDetailScales.x * fadeS * uBump.w);
            }
          }
          diffuseColor.rgb *= 1.0 + 2.0 * uDetailStrength * dot(t, vDetail);
        }`,
      ],
      [
        '#include <normal_fragment_maps>',
        /* glsl */ `#include <normal_fragment_maps>
        // Tilt the (view-space) normal by the relief slope, given along the ground (x east, z south).
        normal = normalize(normal - mat3(viewMatrix) * vec3(detailSlope.x, 0.0, detailSlope.y));`,
      ],
    ]);
  };
  material.fog = false;
  // Shared with other materials that use the detail texture (roads): same uniform object.
  material.userData.detail = uniforms.uDetail;
  material.userData.detailUniforms = uniforms;
  return material;
}

/**
 * Changes the ground detail strength at run time (settings). 0 also skips the texture reads.
 * Has no effect if the shader was compiled without detail (config.detail.strength 0 at start).
 */
export function setDetailStrength(material: THREE.Material, strength: number): void {
  const u = material.userData.detailUniforms as { uDetailStrength: { value: number }; uDetailFade: { value: THREE.Vector4 } } | undefined;
  if (!u) return;
  u.uDetailStrength.value = strength;
  u.uDetailFade.value.w = strength > 0 ? config.detail.fadeEnd : 0; // the shader skips detail beyond w
}

/**
 * Keeps the ground patterns fixed to the ground under a floating origin: the shader works in
 * scene coordinates (small numbers, float32), and the origin's phase in each pattern, computed
 * here in double precision, is added. (originX, originY) = projected coordinates of the origin.
 */
export function setDetailOrigin(material: THREE.Material, originX: number, originY: number): void {
  const u = material.userData.detailUniforms as { uDetailPhase: { value: THREE.Vector4 }; uDetailPhase2: { value: THREE.Vector2 } } | undefined;
  if (!u) return;
  const fract = (v: number) => v - Math.floor(v);
  // Ground coordinates of the origin along the scene axes (x east, z south).
  const gx = originX;
  const gz = -originY;
  const s = 1 / config.detail.scales[0];
  const l = 1 / config.detail.scales[1];
  // The large layer is rotated: mat2(0.8, -0.6, 0.6, 0.8) in GLSL (column-major).
  u.uDetailPhase.value.set(fract(gx * s), fract(gz * s), fract((0.8 * gx + 0.6 * gz) * l), fract((-0.6 * gx + 0.8 * gz) * l));
  u.uDetailPhase2.value.set(fract(gx / 260), fract(gz / 260));
}

/**
 * Fetches the gzip-compressed RGBA detail texture and uploads it with mipmaps, together with the
 * gradient texture of its relief channels and that texture's decode range.
 */
async function loadDetailTexture(url: string, size: number, renderer: THREE.WebGLRenderer): Promise<[THREE.DataTexture, THREE.DataTexture, number]> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  let bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  if (bytes.length !== size * size * 4) throw new Error(`unexpected size ${bytes.length}`);
  const [gradBytes, range] = makeGradientTexture(bytes, size);
  return [dataTexture(bytes, size, renderer), dataTexture(gradBytes, size, renderer), range];
}

/**
 * Central-difference gradients of the clumps (R) and crags (B) patterns, per texture-coordinate
 * unit, encoded around 128: RGBA = (clumps d/du, d/dv, crags d/du, d/dv). Mipmaps of a gradient
 * average correctly, so the relief fades smoothly with distance instead of aliasing (a
 * screen-space-derivative bump sparkled). Returns the bytes and the range they decode to.
 */
function makeGradientTexture(src: Uint8Array, n: number): [Uint8Array, number] {
  const grad = new Float32Array(n * n * 4);
  let max = 0;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const k = (j * n + i) * 4;
      const l = (j * n + ((i + n - 1) % n)) * 4, r = (j * n + ((i + 1) % n)) * 4;
      const u = (((j + n - 1) % n) * n + i) * 4, d = (((j + 1) % n) * n + i) * 4;
      for (let c = 0; c < 2; c++) {
        const ch = c * 2; // R and B
        const gu = ((src[r + ch] - src[l + ch]) / 510) * n;
        const gv = ((src[d + ch] - src[u + ch]) / 510) * n;
        grad[k + ch] = gu;
        grad[k + ch + 1] = gv;
        max = Math.max(max, Math.abs(gu), Math.abs(gv));
      }
    }
  }
  const out = new Uint8Array(n * n * 4);
  for (let k = 0; k < out.length; k++) out[k] = Math.round(127.5 + (grad[k] / max) * 127.5);
  return [out, max];
}

function dataTexture(bytes: Uint8Array, size: number, renderer: THREE.WebGLRenderer): THREE.DataTexture {
  const tex = new THREE.DataTexture(bytes, size, size, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy()); // sharp at grazing angles, cheap enough
  tex.colorSpace = THREE.NoColorSpace; // data, not colour
  tex.needsUpdate = true;
  return tex;
}
