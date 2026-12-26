/**
 * The shared road material: a blended Lambert ribbon (roads.ts) drawn over the terrain, with the
 * atmosphere's haze. Surfaces and markings are procedural, from the per-vertex `road` attribute
 * (across, along, distance to the line end, class):
 *
 * - paved: asphalt grey with white markings per class (config.roads.markings); markings fade out
 *   near line ends; a gravel shoulder beyond the asphalt (config.roads.shoulder); wear by the
 *   road's age (config.roads.wear): patches, sealed cracks, patchy paint, frayed rural edges;
 * - gravel: light brown with darker compacted wheel tracks;
 * - track: two ruts; the strip between them lets the terrain show through.
 *
 * The `join` attribute (roads.ts findJunctions) opens the shoulder or sidewalk where another road
 * joins, with a rounded kerb, breaks the edge lines there and stops centre lines in crossings.
 * Junction patches (junctions.ts) carry class + 64 and plane coordinates in `road`: the class's
 * surface with its wear, opaque, with no shoulder, markings or wheel tracks.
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
const MARKINGS: Record<string, number> = { none: 0, full: 1, centre: 2, edges: 3, wide: 4, solid: 5, lanes: 6 };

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
    uRoadCrumble: { value: classes.map((c) => r.wear.crumbleClass[c.name] ?? r.wear.crumble[c.surface] ?? 0) },
    // corner radius, tone spread, patch share, crack darkness
    uRoadWear: { value: new THREE.Vector4(r.junctionCorner, r.wear.tone, r.wear.patches, r.wear.cracks) },
    uRoadMarkWear: { value: r.wear.markings },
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
      ['#include <common>', '#include <common>\nattribute vec4 road;\nattribute vec4 join;\nvarying vec4 vRoad;\nvarying vec4 vJoin;'],
      ['#include <begin_vertex>', '#include <begin_vertex>\nvRoad = road;\nvJoin = join;'],
    ]);
    shader.fragmentShader = patchChunks(shader.fragmentShader, [
      [
        '#include <common>',
        /* glsl */ `#include <common>
        #define ROAD_CLASSES ${Math.max(1, classes.length)}
        varying vec4 vRoad;
        varying vec4 vJoin; // junction zone distance left, right, of a crossing; road hash
        uniform sampler2D uDetail;
        uniform vec4 uRoadClass[ROAD_CLASSES]; // driven half width, surface, markings, soft edge
        uniform float uRoadShoulder[ROAD_CLASSES]; // shoulder (or sidewalk) width beyond the driven edge
        uniform float uRoadSidewalk[ROAD_CLASSES]; // 1: the shoulder is a sidewalk with a kerb
        uniform float uRoadCrumble[ROAD_CLASSES]; // how far the edges fray (m)
        uniform vec4 uRoadWear; // junction corner radius, tone spread, patch share, crack darkness
        uniform float uRoadMarkWear;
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
        }
        // Hash of a cell; wrapped first, so it stays exact for cells tens of kilometres along a road.
        float roadHash(vec2 c) {
          c = mod(c, 289.0);
          return fract(sin(dot(c, vec2(12.9898, 78.233))) * 43758.5453);
        }`,
      ],
      [
        '#include <color_fragment>',
        /* glsl */ `#include <color_fragment>
        {
          // Junction patches (junctions.ts) carry class + 64 and plane coordinates: plain surface.
          float patchMode = step(63.5, vRoad.w);
          float notPatch = 1.0 - patchMode;
          int ci = int(vRoad.w + 0.5 - 64.0 * patchMode);
          vec4 rc = uRoadClass[ci];
          float shoulder = uRoadShoulder[ci];
          float a = vRoad.x;
          float aa = abs(a);
          // Narrower near a lane's end (roads.ts taperAt: 0.1 × metres in the class's fraction).
          float narrow = notPatch * max(0.0, 10.0 * (vRoad.w - float(ci)));
          float hw = rc.x - narrow;
          float s = vRoad.y;
          // Derivatives and texture reads before any branching.
          float fa = max(fwidth(aa), 1e-4);
          float fs = max(fwidth(s), 1e-4);
          vec4 fine = texture(uDetail, vec2(a, s) * vec2(0.37, 0.29));
          vec4 coarse = texture(uDetail, vec2(a, s) * vec2(0.13, 0.04));
          float grain = fine.g - 0.5;
          // The road's own age (from its id): wear grows with it.
          float age = vJoin.w;
          float worn = smoothstep(0.25, 1.0, age);
          // Frayed edges on rural roads: the driven edge and the outer edge wander a little.
          float crumble = uRoadCrumble[ci];
          float hwE = hw + crumble * ((coarse.r - 0.5) * 1.8 + (fine.b - 0.5) * 0.3);
          float outer = hw + shoulder + crumble * (coarse.b - 0.5) * 1.6;
          float alpha = 1.0 - smoothstep(outer - 0.5 * rc.w, outer + 0.5 * rc.w, aa);
          // Junctions: u = distance along the road from this side's junction zone (negative
          // inside), v = distance beyond the driven edge. The shoulder or sidewalk is where both
          // are positive, with the kerb rounded at the corner (sd: signed distance to it).
          float u = a > 0.0 ? vJoin.x : vJoin.y;
          float v = aa - hwE;
          float R = uRoadWear.x;
          float sd = (u < R && v < R) ? R - length(vec2(R) - vec2(u, v)) : min(u, v);
          float onShoulder = smoothstep(-0.5 * fa, 0.5 * fa, sd) * step(0.01, shoulder) * notPatch;
          // Inside the zone the joining road is drawn: open up, but fill the rounded corner.
          alpha *= mix(smoothstep(-0.7, -0.2, u), 1.0, smoothstep(-0.5 * fa, 0.5 * fa, -v));
          vec3 shoulderCol = uShoulder * (1.0 + 0.5 * grain);
          if (uRoadSidewalk[ci] > 0.5) {
            // Concrete slabs (a faint joint every 2 m) and a kerb along the driven edge.
            float joint = roadLine(mod(s, 2.0), 1.0, 0.02, fs);
            float kerb = 1.0 - smoothstep(0.15 - 0.5 * fa, 0.15 + 0.5 * fa, sd);
            shoulderCol = mix(uSidewalk * (1.0 + 0.25 * grain) * (1.0 - 0.12 * joint), uKerb, kerb);
          }
          vec3 col;
          float mark = 0.0; // painted markings (they stay brighter when wet)
          int surface = int(rc.y + 0.5);
          if (surface == 0) {
            // Wheel tracks polished slightly lighter, two per carriageway half.
            float lane = hw > 2.5 ? 0.5 * hw : hw;
            float wt = 1.0 - smoothstep(0.2, 0.5, abs(abs(mod(aa, lane) - 0.5 * lane) - 0.75));
            col = uPaved * (1.0 + 0.5 * grain) * (1.0 + 0.07 * wt * notPatch);
            col *= 1.0 + uRoadWear.y * (fract(age * 7.31) - 0.5);
            // Repaired patches: some 2 × 5 m cells of darker (fresh) or greyer asphalt, faded
            // out where a cell gets small on screen.
            vec2 cell = floor(vec2(a * 0.5, s * 0.2));
            float ph = roadHash(cell + vec2(17.0, 113.0) * age);
            vec2 f = fract(vec2(a * 0.5, s * 0.2));
            vec2 lo = vec2(0.1, 0.05) + 0.3 * vec2(roadHash(cell + 7.0), roadHash(cell + 13.0));
            vec2 hi = vec2(0.9, 0.95) - 0.3 * vec2(roadHash(cell + 19.0), roadHash(cell + 23.0));
            vec2 pw = vec2(fa * 0.5, fs * 0.2);
            vec2 inP = clamp((f - lo) / pw + 0.5, 0.0, 1.0) * clamp((hi - f) / pw + 0.5, 0.0, 1.0);
            // Not on junction patches, whose plane coordinates would square them to the map.
            float repair = inP.x * inP.y * step(1.0 - uRoadWear.z * worn, ph) * (1.0 - smoothstep(0.08, 0.3, fs)) * notPatch;
            col *= 1.0 - repair * (ph > 1.0 - 0.5 * uRoadWear.z * worn ? 0.22 : -0.08);
            // Sealed cracks: a wavy one along the road and transverse ones every 7–15 m, in
            // stretches; thinner than a pixel they fade to a faint darkening.
            float cr = 0.0;
            float lon = 0.25 * sin(s * 0.19 + age * 40.0) + 0.1 * sin(s * 0.83 + a);
            cr = roadLine(a, lon + (hw > 2.5 ? 0.0 : 0.4 * hw), 0.012, fa) * step(0.55, roadHash(vec2(floor(s / 23.0), age * 50.0)));
            float period = 7.0 + 8.0 * fract(age * 3.7);
            float ts = s + 0.35 * sin(a * 1.9 + age * 9.0) + 0.15 * sin(a * 5.3);
            cr = max(cr, roadLine(mod(ts, period), 0.5 * period, 0.012, fs) * step(0.45, roadHash(vec2(floor(ts / period), 31.0 + age * 77.0))));
            col *= 1.0 - uRoadWear.w * worn * cr * notPatch;
            int marks = int(rc.z + 0.5);
            float lw = 0.06; // 12 cm lines
            // Edge lines break where a road joins (at the start of the kerb's curve).
            float edge = roadLine(aa, hw - 0.35, lw, fa) * smoothstep(0.3 * R, 0.6 * R, u);
            float centre = 0.0;
            if (marks == 1 || marks == 2) centre = roadLine(a, 0.0, lw, fa) * roadDash(s, 12.0, 3.0, fs);
            float m = 0.0;
            if (marks == 1 || marks == 4 || marks == 5 || marks == 6) m = max(m, edge);
            if (marks == 2 || marks == 3) m = max(m, edge * roadDash(s, 6.0, 3.0, fs));
            if (marks == 4) {
              centre = max(centre, roadLine(aa, 0.18, lw, fa));
              centre = max(centre, roadLine(aa, 0.5 * hw, lw, fa) * roadDash(s, 12.0, 3.0, fs));
            }
            if (marks == 6) {
              // Lane lines between the edge lines, one lane per 4 m of driven width (where a lane
              // tapers in or out, of the width there: a lane line starts once it is wide enough).
              float e = hw - 0.35;
              float lanes = max(1.0, floor(0.5 * hw + 0.5));
              float lane = 2.0 * e / lanes;
              for (int k = 1; k < 4; k++) {
                if (float(k) < lanes) centre = max(centre, roadLine(a, float(k) * lane - e, lw, fa) * roadDash(s, 12.0, 3.0, fs));
              }
            }
            // Centre and lane lines stop inside a crossing.
            m = max(m, centre * smoothstep(-0.5, 0.5, vJoin.z));
            m *= smoothstep(3.0, 9.0, vRoad.z); // no markings at line ends
            // Worn paint: patchy on old roads (fades to its average at a distance).
            m *= 1.0 - uRoadMarkWear * worn * smoothstep(0.35, 0.7, fine.r) * (1.0 - smoothstep(0.05, 0.4, fs));
            m *= notPatch;
            col = mix(col, uMarking, 0.9 * m);
            mark = m;
          } else if (surface == 1) {
            // Compacted wheel tracks (two lanes on wide roads, one on narrow ones).
            float t1 = hw > 2.5 ? 0.3 * hw : 0.45 * hw;
            float t2 = hw > 2.5 ? 0.72 * hw : t1;
            float tracks = max(1.0 - smoothstep(0.2, 0.5, abs(aa - t1)), 1.0 - smoothstep(0.2, 0.5, abs(aa - t2)));
            col = uGravel * (1.0 + 0.45 * grain) * (1.0 - 0.13 * tracks * notPatch);
            col *= 1.0 + 0.7 * uRoadWear.y * (fract(age * 7.31) - 0.5);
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
          diffuseColor.a = mix(alpha, 1.0, patchMode);
        }`,
      ],
    ]);
  };
  material.fog = false;
  return material;
}
