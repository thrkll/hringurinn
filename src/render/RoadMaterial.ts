/**
 * The shared road material: a blended Lambert ribbon (roads.ts) drawn over the terrain, with the
 * atmosphere's haze. Surfaces and markings are procedural, from the per-vertex `road` attribute
 * (across, along, distance to the line end, class):
 *
 * - paved: asphalt grey with white markings per class (config.roads.markings); markings fade out
 *   near line ends, i.e. at junctions; a gravel shoulder beyond the asphalt (config.roads.shoulder);
 * - gravel: light brown with darker compacted wheel tracks;
 * - track: two ruts; the strip between them lets the terrain show through.
 *
 * Every edge fades into the terrain over a few decimetres (blending, no hard cut-out). Lines
 * are antialiased with screen-space derivatives and fade to their average when thinner than a
 * pixel, so distant roads do not shimmer. The ground detail texture adds grain.
 */
import * as THREE from 'three';
import { config } from '../config.ts';
import { patchChunks, type Atmosphere } from './Atmosphere.ts';
import type { RoadClassInfo } from '../terrain/roads.ts';

const SURFACES: Record<string, number> = { paved: 0, gravel: 1, track: 2 };
const MARKINGS: Record<string, number> = { none: 0, full: 1, centre: 2, edges: 3, wide: 4 };

export function createRoadMaterial(atmosphere: Atmosphere, classes: RoadClassInfo[], detail: { value: THREE.Texture }): THREE.MeshLambertMaterial {
  const r = config.roads;
  const srgb = (c: readonly number[]) => new THREE.Color().setRGB(c[0], c[1], c[2], THREE.SRGBColorSpace);
  const uniforms = {
    uDetail: detail,
    uRoadClass: {
      value: classes.map(
        (c) => new THREE.Vector4(c.width / 2, SURFACES[c.surface] ?? 1, MARKINGS[r.markings[c.name] ?? 'none'] ?? 0, r.softEdge[c.surface] ?? 0.5),
      ),
    },
    uRoadShoulder: { value: classes.map((c) => r.sidewalk[c.name] ?? r.classShoulder[c.name] ?? r.shoulder[c.surface] ?? 0) },
    uRoadSidewalk: { value: classes.map((c) => (r.sidewalk[c.name] ? 1 : 0)) },
    uSidewalk: { value: srgb(r.colours.sidewalk) },
    uKerb: { value: srgb(r.colours.kerb) },
    uPaved: { value: srgb(r.colours.paved) },
    uGravel: { value: srgb(r.colours.gravel) },
    uTrack: { value: srgb(r.colours.track) },
    uMarking: { value: srgb(r.colours.marking) },
    uShoulder: { value: srgb(r.colours.shoulder) },
  };

  const material = new THREE.MeshLambertMaterial({
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -2,
  });
  material.onBeforeCompile = (shader) => {
    atmosphere.patchShader(shader);
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = patchChunks(shader.vertexShader, [
      ['#include <common>', '#include <common>\nattribute vec4 road;\nvarying vec4 vRoad;'],
      ['#include <begin_vertex>', '#include <begin_vertex>\nvRoad = road;'],
    ]);
    shader.fragmentShader = patchChunks(shader.fragmentShader, [
      [
        '#include <common>',
        /* glsl */ `#include <common>
        #define ROAD_CLASSES ${Math.max(1, classes.length)}
        varying vec4 vRoad;
        uniform sampler2D uDetail;
        uniform vec4 uRoadClass[ROAD_CLASSES]; // driven half width, surface, markings, soft edge
        uniform float uRoadShoulder[ROAD_CLASSES]; // shoulder (or sidewalk) width beyond the driven edge
        uniform float uRoadSidewalk[ROAD_CLASSES]; // 1: the shoulder is a sidewalk with a kerb
        uniform vec3 uSidewalk;
        uniform vec3 uKerb;
        uniform vec3 uPaved;
        uniform vec3 uGravel;
        uniform vec3 uTrack;
        uniform vec3 uMarking;
        uniform vec3 uShoulder;

        // Coverage of a line of half width w centred at c; at least a pixel wide but dimmed in
        // proportion, so its average brightness is kept when it is thinner than a pixel.
        float roadLine(float x, float c, float w, float fx) {
          float wp = max(w, 0.5 * fx);
          return clamp((wp - abs(x - c)) / fx + 0.5, 0.0, 1.0) * (w / wp);
        }
        // Dash pattern: 'on' metres of every 'period', antialiased along the road; tends to the
        // duty cycle when the dashes get smaller than a pixel.
        float roadDash(float s, float period, float on, float fs) {
          float x = mod(s, period);
          float d = clamp((on - x) / fs + 0.5, 0.0, 1.0) * clamp(x / fs + 0.5, 0.0, 1.0);
          return mix(d, on / period, clamp(fs * 2.0 / on - 0.5, 0.0, 1.0));
        }`,
      ],
      [
        '#include <color_fragment>',
        /* glsl */ `#include <color_fragment>
        {
          int ci = int(vRoad.w + 0.5);
          vec4 rc = uRoadClass[ci];
          float shoulder = uRoadShoulder[ci];
          float a = vRoad.x;
          float aa = abs(a);
          float hw = rc.x;
          // Derivatives and texture reads before any branching.
          float fa = max(fwidth(aa), 1e-4);
          float fs = max(fwidth(vRoad.y), 1e-4);
          float grain = texture(uDetail, vec2(a, vRoad.y) * vec2(0.37, 0.29)).g - 0.5;
          float outer = hw + shoulder;
          float alpha = 1.0 - smoothstep(outer - 0.5 * rc.w, outer + 0.5 * rc.w, aa);
          // Gravel shoulder (lighter, loose) between the driven edge and the outer edge.
          float onShoulder = smoothstep(hw - 0.5 * fa, hw + 0.5 * fa, aa) * step(0.01, shoulder);
          vec3 shoulderCol = uShoulder * (1.0 + 0.5 * grain);
          if (uRoadSidewalk[ci] > 0.5) {
            // Concrete slabs (a faint joint every 2 m) and a kerb along the driven edge.
            float joint = roadLine(mod(vRoad.y, 2.0), 1.0, 0.02, fs);
            float kerb = 1.0 - smoothstep(0.15 - 0.5 * fa, 0.15 + 0.5 * fa, aa - hw);
            shoulderCol = mix(uSidewalk * (1.0 + 0.25 * grain) * (1.0 - 0.12 * joint), uKerb, kerb);
          }
          vec3 col;
          float mark = 0.0; // painted markings (they stay brighter when wet)
          int surface = int(rc.y + 0.5);
          if (surface == 0) {
            // Wheel tracks polished slightly lighter, two per carriageway half.
            float lane = hw > 2.5 ? 0.5 * hw : hw;
            float wt = 1.0 - smoothstep(0.2, 0.5, abs(abs(mod(aa, lane) - 0.5 * lane) - 0.75));
            col = uPaved * (1.0 + 0.5 * grain) * (1.0 + 0.07 * wt);
            int marks = int(rc.z + 0.5);
            float lw = 0.06; // 12 cm lines
            float edge = roadLine(aa, hw - 0.35, lw, fa);
            float m = 0.0;
            if (marks == 1 || marks == 2) m = roadLine(a, 0.0, lw, fa) * roadDash(vRoad.y, 12.0, 3.0, fs);
            if (marks == 1 || marks == 4) m = max(m, edge);
            if (marks == 2 || marks == 3) m = max(m, edge * roadDash(vRoad.y, 6.0, 3.0, fs));
            if (marks == 4) {
              m = max(m, roadLine(aa, 0.18, lw, fa));
              m = max(m, roadLine(aa, 0.5 * hw, lw, fa) * roadDash(vRoad.y, 12.0, 3.0, fs));
            }
            m *= smoothstep(3.0, 9.0, vRoad.z); // no markings inside junctions
            col = mix(col, uMarking, 0.9 * m);
            mark = m;
          } else if (surface == 1) {
            // Compacted wheel tracks (two lanes on wide roads, one on narrow ones).
            float t1 = hw > 2.5 ? 0.3 * hw : 0.45 * hw;
            float t2 = hw > 2.5 ? 0.72 * hw : t1;
            float tracks = max(1.0 - smoothstep(0.2, 0.5, abs(aa - t1)), 1.0 - smoothstep(0.2, 0.5, abs(aa - t2)));
            col = uGravel * (1.0 + 0.45 * grain) * (1.0 - 0.13 * tracks);
          } else {
            float rut = 1.0 - smoothstep(0.18, 0.42, abs(aa - 0.75));
            col = uTrack * (1.0 + 0.5 * grain);
            alpha *= mix(0.25, 0.85, rut);
          }
          diffuseColor.rgb = mix(col, shoulderCol, onShoulder);
          // Wet: darker, and at grazing angles a sheen of the sky (Fresnel-like).
          diffuseColor.rgb *= mix(vec3(1.0), uWetRoad, uWet * (1.0 - 0.7 * mark));
          float graze = 1.0 - abs(normalize(cameraPosition - vHazeWorld).y);
          diffuseColor.rgb = mix(diffuseColor.rgb, uHaze, uWet * 0.5 * pow(graze, 8.0));
          // Snow: packed and grey-white on the road, cleared where the wheels run.
          diffuseColor.rgb = mix(diffuseColor.rgb, uSnowColour * 0.85, uSnow * 0.6);
          diffuseColor.a = alpha;
        }`,
      ],
    ]);
  };
  material.fog = false;
  return material;
}
