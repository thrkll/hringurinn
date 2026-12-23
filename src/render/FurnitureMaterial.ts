/**
 * The road furniture material (edge posts and guard rails, src/terrain/furniture.ts): Lambert with
 * vertex colours and the atmosphere patch. Reflectors (the `glow` attribute) are retroreflective:
 * they send the headlights' light back towards the car, so from behind the wheel they shine far
 * beyond the reach of the beam (config.furniture.reflectorGain). Far away a reflector would be
 * smaller than a pixel and flicker or vanish, so the vertex shader grows it to a minimum size on
 * screen (uPixel: metres per pixel per metre of distance, set before each draw).
 */
import * as THREE from 'three';
import { config } from '../config.ts';
import { patchChunks, type Atmosphere } from './Atmosphere.ts';

export function createFurnitureMaterial(atmosphere: Atmosphere): THREE.MeshLambertMaterial {
  const material = new THREE.MeshLambertMaterial({ vertexColors: true });
  const uniforms = { uReflectGain: { value: config.furniture.reflectorGain }, uPixel: { value: 0.002 } };
  const size = new THREE.Vector2();
  // For Mesh.onBeforeRender of every furniture mesh (no allocation).
  material.userData.beforeRender = (renderer: THREE.WebGLRenderer, _scene: THREE.Scene, camera: THREE.Camera) => {
    renderer.getDrawingBufferSize(size);
    uniforms.uPixel.value = 2 / (camera.projectionMatrix.elements[5] * Math.max(1, size.y));
  };
  material.onBeforeCompile = (shader) => {
    atmosphere.patchShader(shader);
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = patchChunks(shader.vertexShader, [
      ['#include <common>', '#include <common>\nattribute float glow;\nvarying float vGlow;\nuniform float uPixel;'],
      [
        '#include <begin_vertex>',
        /* glsl */ `#include <begin_vertex>
        float code = floor(glow * 255.0 + 0.5);
        vGlow = code > 0.0 ? 1.0 : 0.0;
        if (code > 0.0) {
          // At least about 1.5 pixels across, 2 high (the reflector is 5 x 12 cm).
          vec3 across = normalize(cross(vec3(0.0, 1.0, 0.0), objectNormal));
          float pix = length((modelMatrix * vec4(transformed, 1.0)).xyz - cameraPosition) * uPixel;
          float sa = (code == 2.0 || code == 3.0) ? 1.0 : -1.0;
          float su = code >= 3.0 ? 1.0 : -1.0;
          transformed += across * (sa * max(0.0, 0.75 * pix - 0.025)) + vec3(0.0, su * max(0.0, pix - 0.06), 0.0);
        }`,
      ],
    ]);
    shader.fragmentShader = patchChunks(shader.fragmentShader, [
      ['#include <common>', '#include <common>\nvarying float vGlow;\nuniform float uReflectGain;'],
      [
        '#include <emissivemap_fragment>',
        /* glsl */ `#include <emissivemap_fragment>
        if (vGlow > 0.0) {
          // Retroreflection: light from the headlight cone comes back along its own path, so it
          // falls off slowly with distance and only where the reflector faces the lamps.
          vec3 d = vHazeWorld - uHeadPos;
          float dist = length(d);
          vec3 l = d / max(dist, 0.1);
          float cone = smoothstep(uHeadCone.y - 0.05, uHeadCone.x, dot(l, uHeadDir));
          float fall = 1.0 / (1.0 + dist * dist / (16.0 * uHeadCone.z * uHeadCone.z));
          vec3 toLamp = (viewMatrix * vec4(-l, 0.0)).xyz;
          float facing = smoothstep(0.2, 0.7, dot(normal, toLamp));
          totalEmissiveRadiance += vGlow * diffuseColor.rgb * uHeadColour * (cone * fall * facing * uLights * uReflectGain);
        }`,
      ],
    ]);
  };
  material.fog = false;
  return material;
}
