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
 * Where a road has surveyed markings (the `mark` attribute, src/terrain/markings.ts), their
 * centre and edge line patterns replace the class's; lane lines of multi-lane classes stay.
 * Surveyed painted shapes (stop lines, crossings, arrows …) carry class 128 (paint mode): paint
 * colour, worn like the lines, a little fainter where they get small on screen.
 *
 * The `join` attribute (roads.ts findJunctions) opens the shoulder or sidewalk where another road
 * joins, with a rounded kerb, breaks the edge lines there and stops centre lines in crossings.
 * Junction patches (junctions.ts) carry class + 64 and plane coordinates in `road`: the class's
 * surface with its wear, opaque, with no shoulder, markings or wheel tracks.
 *
 * Every edge fades into the terrain over a few decimetres (blending, no hard cut-out). Lines
 * are antialiased with screen-space derivatives and fade to their average when thinner than a
 * pixel, so distant roads do not shimmer. The ground detail texture adds grain, and paved
 * surfaces carry a photographed asphalt or chip-seal texture (config.roads.texture), looked up
 * twice in ground coordinates at different scales and angles, so neither the repeat nor the
 * joins between ribbons and junction patches show.
 */
import * as THREE from 'three';
import { config } from '../config.ts';
import { patchChunks, type Atmosphere } from './Atmosphere.ts';
import { dataTexture, fetchBytes } from './TerrainMaterial.ts';
import type { RoadClassInfo } from '../terrain/roads.ts';

const SURFACES: Record<string, number> = { paved: 0, gravel: 1, track: 2 };
const MARKINGS: Record<string, number> = { none: 0, full: 1, centre: 2, edges: 3, wide: 4, solid: 5, lanes: 6 };

// The second texture lookup: rotated by TEX_TURN radians and scaled by TEX_SCALE.
const TEX_TURN = 0.6;
const TEX_SCALE = 0.73;

export function createRoadMaterial(atmosphere: Atmosphere, classes: RoadClassInfo[], detail: { value: THREE.Texture }, renderer: THREE.WebGLRenderer): THREE.MeshLambertMaterial {
  const r = config.roads;
  const t = r.texture;
  const srgb = (c: readonly number[]) => new THREE.Color().setRGB(c[0], c[1], c[2], THREE.SRGBColorSpace);
  // Neutral until the texture has loaded (0.5 = no change).
  const placeholder = new THREE.DataTexture(new Uint8Array([128, 128, 128, 128]), 1, 1);
  placeholder.needsUpdate = true;
  const uniforms = {
    uDetail: detail,
    uRoadTex: { value: placeholder as THREE.Texture },
    uRoadTexPhase: { value: new THREE.Vector4() }, // see setRoadOrigin
    uRoadTexScale: { value: new THREE.Vector2(1 / t.metres, t.strength) },
    uRoadChip: { value: classes.map((c) => (t.chipSeal.includes(c.name) ? 1 : 0)) },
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
    // Drawing-buffer height (pixels), read when the uniform is uploaded: lines widen to a pixel.
    uViewportH: {
      get value() {
        return renderer.domElement.height || 1;
      },
    },
  };

  if (t.strength > 0) {
    fetchBytes(new URL(t.url, document.baseURI).href, t.size * t.size * 2)
      .then((bytes) => (uniforms.uRoadTex.value = dataTexture(bytes, t.size, renderer, THREE.RGFormat)))
      .catch((err) => console.warn(`Road texture unavailable: ${err}`));
  }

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
      ['#include <common>', '#include <common>\nattribute vec4 road;\nattribute vec4 join;\nattribute vec4 mark;\nattribute vec4 mark2;\nvarying vec4 vRoad;\nvarying vec4 vJoin;\nvarying vec4 vMark;\nvarying vec4 vMark2;\nvarying float vLineDim;\nuniform float uViewportH;'],
      [
        '#include <begin_vertex>',
        /* glsl */ `#include <begin_vertex>
        vRoad = road;
        vJoin = join;
        vMark = mark;
        vMark2 = mark2;
        vLineDim = 1.0;
        // Painted lines and kerbs (surfaces.ts: across position in road.z, normal and half width in
        // join): at least about a pixel wide, dimmed in proportion, so distant lines do not shimmer.
        if (road.w > 127.5 && road.w < 129.5 && abs(road.z) <= 1.0) {
          float depth = -(modelViewMatrix * vec4(transformed, 1.0)).z;
          float pix = 2.0 * depth / (projectionMatrix[1][1] * uViewportH);
          float extra = max(0.0, 0.75 * pix - join.z);
          transformed.xz += join.xy * road.z * extra;
          vLineDim = join.z / (join.z + extra);
        }`,
      ],
    ]);
    shader.fragmentShader = patchChunks(shader.fragmentShader, [
      [
        '#include <common>',
        /* glsl */ `#include <common>
        #define ROAD_CLASSES ${Math.max(1, classes.length)}
        varying vec4 vRoad;
        varying vec4 vJoin; // junction zone distance left, right, of a crossing; road hash
        varying vec4 vMark; // surveyed centre pattern (-1: none surveyed), centre offset, left and right edge patterns (-1: the class's)
        varying vec4 vMark2; // surveyed left and right edge offsets, left and right lane-line patterns
        varying float vLineDim; // painted lines widened to a pixel: their coverage
        uniform sampler2D uDetail;
        uniform vec4 uRoadClass[ROAD_CLASSES]; // driven half width, surface, markings, soft edge
        uniform float uRoadShoulder[ROAD_CLASSES]; // shoulder (or sidewalk) width beyond the driven edge
        uniform float uRoadSidewalk[ROAD_CLASSES]; // 1: the shoulder is a sidewalk with a kerb
        uniform float uRoadCrumble[ROAD_CLASSES]; // how far the edges fray (m)
        uniform vec4 uRoadWear; // junction corner radius, tone spread, patch share, crack darkness
        uniform float uRoadMarkWear;
        uniform sampler2D uRoadTex; // R asphalt, G chip seal
        uniform vec4 uRoadTexPhase; // phases of the scene origin in the two lookups
        uniform vec2 uRoadTexScale; // repeats per metre, strength
        uniform float uRoadChip[ROAD_CLASSES]; // 1: chip seal, 0: asphalt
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
        // A surveyed marking pattern (markings.ts MARK_PATTERNS) at x across it (+ left): single
        // lines (solid or line/gap metres) and double lines 0.3 m apart (11: solid left, dashed
        // right; 12: the reverse).
        float markLine(int code, float x, float s, float w, float fx, float fs) {
          if (code <= 0) return 0.0;
          if (code >= 10) {
            float l = roadLine(x, 0.15, w, fx);
            float r = roadLine(x, -0.15, w, fx);
            if (code == 11) r *= roadDash(s, 12.0, 3.0, fs);
            if (code == 12) l *= roadDash(s, 12.0, 3.0, fs);
            return max(l, r);
          }
          float c = roadLine(x, 0.0, w, fx);
          if (code == 1) return c;
          vec2 d = code == 2 ? vec2(3.0, 12.0) : code == 3 ? vec2(9.0, 12.0) : code == 4 ? vec2(1.0, 4.0)
            : code == 5 ? vec2(2.0, 4.0) : code == 6 ? vec2(3.0, 6.0) : code == 7 ? vec2(1.0, 2.0)
            : code == 8 ? vec2(3.0, 4.0) : vec2(5.0, 10.0);
          return c * roadDash(s, d.y, d.x, fs);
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
          // Painted shapes (markings.ts) carry 128 and tile coordinates.
          // Surface polygons (surfaces.ts) carry 192 + surface (+ 0.5 × chip seal), plane
          // coordinates and the distance to the surface's edge.
          float surfMode = step(191.5, vRoad.w);
          float paintMode = step(127.5, vRoad.w) - surfMode;
          float patchMode = step(63.5, vRoad.w) - paintMode - surfMode;
          float notPatch = 1.0 - patchMode;
          int ci = surfMode > 0.5 ? 0 : int(vRoad.w + 0.5 - 64.0 * patchMode - 128.0 * paintMode);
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
          float fd = max(fwidth(vRoad.z), 1e-4);
          vec4 fine = texture(uDetail, vec2(a, s) * vec2(0.37, 0.29));
          vec4 coarse = texture(uDetail, vec2(a, s) * vec2(0.13, 0.04));
          float grain = fine.g - 0.5;
          // Photographed surface: two lookups whose sum (centred, rescaled) keeps the contrast.
          vec2 tw = vHazeWorld.xz * uRoadTexScale.x;
          vec2 t2 = mat2(${Math.cos(TEX_TURN).toFixed(6)}, ${Math.sin(TEX_TURN).toFixed(6)}, ${(-Math.sin(TEX_TURN)).toFixed(6)}, ${Math.cos(TEX_TURN).toFixed(6)}) * tw * ${TEX_SCALE.toFixed(4)};
          vec2 rt = texture(uRoadTex, tw + uRoadTexPhase.xy).rg + texture(uRoadTex, t2 + uRoadTexPhase.zw).rg - 1.0;
          float photo = 0.7071 * uRoadTexScale.y * (uRoadChip[ci] > 0.5 ? rt.g : rt.r);
          // Map-space noise for wear on surface polygons (no along/across coordinates there).
          vec2 mw = vHazeWorld.xz;
          float mwFar = 1.0 - smoothstep(0.08, 0.3, length(fwidth(mw)));
          float blot = texture(uDetail, mw * 0.019).r + 0.6 * texture(uDetail, mw.yx * 0.047 + 0.31).r;
          float wig = texture(uDetail, mw * 0.11).b;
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
          // Surface polygons and paint shade below: skip the ribbon surfaces for them.
          int surface = surfMode + paintMode > 0.5 ? 3 : int(rc.y + 0.5);
          if (surface == 3) {
            col = uPaved;
          } else if (surface == 0) {
            // Wheel tracks polished slightly lighter, two per carriageway half.
            float lane = hw > 2.5 ? 0.5 * hw : hw;
            float wt = 1.0 - smoothstep(0.2, 0.5, abs(abs(mod(aa, lane) - 0.5 * lane) - 0.75));
            col = uPaved * (1.0 + 0.3 * grain + photo) * (1.0 + 0.07 * wt * notPatch);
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
            float edgeOpen = smoothstep(0.3 * R, 0.6 * R, u);
            float edge = roadLine(aa, hw - 0.35, lw, fa) * edgeOpen;
            float centre = 0.0;
            float laneLines = 0.0;
            if (marks == 1 || marks == 2) centre = roadLine(a, 0.0, lw, fa) * roadDash(s, 12.0, 3.0, fs);
            float m = 0.0;
            if (marks == 1 || marks == 4 || marks == 5 || marks == 6) m = max(m, edge);
            if (marks == 2 || marks == 3) m = max(m, edge * roadDash(s, 6.0, 3.0, fs));
            if (marks == 4) {
              centre = max(centre, roadLine(aa, 0.18, lw, fa));
              laneLines = roadLine(aa, 0.5 * hw, lw, fa) * roadDash(s, 12.0, 3.0, fs);
            }
            if (marks == 6) {
              // Lane lines between the edge lines, one lane per 4 m of driven width (where a lane
              // tapers in or out, of the width there: a lane line starts once it is wide enough).
              float e = hw - 0.35;
              float lanes = max(1.0, floor(0.5 * hw + 0.5));
              float lane = 2.0 * e / lanes;
              for (int k = 1; k < 4; k++) {
                if (float(k) < lanes) laneLines = max(laneLines, roadLine(a, float(k) * lane - e, lw, fa) * roadDash(s, 12.0, 3.0, fs));
              }
            }
            if (vMark.x > -0.5) {
              // Surveyed: the centre line at its offset, edge lines at theirs (a side with none
              // surveyed keeps the class's), lane lines halfway between centre and edge.
              centre = markLine(int(vMark.x + 0.5), a - vMark.y, s, lw, fa, fs);
              float ec = a > 0.0 ? vMark.z : vMark.w;
              float eo = ec < -0.5 ? hw - 0.35 : min(a > 0.0 ? vMark2.x : vMark2.y, hw - 0.15);
              if (ec > -0.5) m = markLine(int(ec + 0.5), aa - eo, s, lw, fa, fs) * edgeOpen;
              int lc = int((a > 0.0 ? vMark2.z : vMark2.w) + 0.5);
              if (lc > 0 || marks != 6) laneLines = markLine(lc, a - 0.5 * (vMark.y + (a > 0.0 ? eo : -eo)), s, lw, fa, fs);
            }
            // Centre and lane lines stop inside a crossing.
            m = max(m, max(centre, laneLines) * smoothstep(-0.5, 0.5, vJoin.z));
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
          if (paintMode > 0.5) {
            bool kerbLine = vRoad.w > 128.5;
            bool line = abs(vRoad.z) <= 1.0;
            col = kerbLine ? uKerb * (1.0 + 0.2 * grain) : uMarking;
            onShoulder = 0.0;
            float wornPaint = kerbLine ? 0.0 : uRoadMarkWear * smoothstep(0.35, 0.7, fine.r) * smoothstep(0.3, 1.0, vJoin.w);
            // Shapes fade where they get small on screen; lines are widened instead (vLineDim).
            float small = line ? vLineDim : mix(1.0, 0.45, smoothstep(0.1, 0.4, max(fa, fs)));
            alpha = (kerbLine ? 0.95 : 0.92) * (1.0 - wornPaint) * small;
            mark = kerbLine ? 0.0 : 1.0;
          }
          if (surfMode > 0.5) {
            float sIdx = floor(vRoad.w - 191.99);
            float chip = clamp((vRoad.w - 192.0 - sIdx) * 2.0, 0.0, 1.0);
            float dEdge = vRoad.z; // metres to the surface's edge, negative inside
            float shoulderW = vJoin.x;
            float sidewalkF = vJoin.y;
            float fray = vJoin.z;
            float noise = (coarse.r - 0.5) * 1.8 + (fine.b - 0.5) * 0.3;
            onShoulder = 0.0;
            mark = 0.0;
            if (sIdx < 0.5) {
              float ph = 0.7071 * uRoadTexScale.y * mix(rt.r, rt.g, chip);
              col = uPaved * (1.0 + 0.3 * grain + ph);
              // (Surfaces' age is smooth over the map: surfaces.ts surfaceAge.)
              col *= 1.0 + uRoadWear.y * (age - 0.5);
              float sWorn = smoothstep(0.25, 1.0, age);
              // Repairs: irregular blots of fresher (darker) asphalt, more on older roads.
              // (blot: median 0.8, 95th percentile 1.12): up to about 8 % of an old road.
              float bt = 1.24 - 1.0 * uRoadWear.z * sWorn;
              float bw = max(fwidth(blot), 0.004);
              float repair = smoothstep(bt - bw, bt + bw, blot) * mwFar;
              col *= 1.0 - 0.17 * repair;
              // A sealed crack along a frayed edge, wandering about 0.3 m inside it.
              float ecr = roadLine(dEdge, -0.3 + 0.12 * (wig - 0.5), 0.012, fd) * (1.0 - sidewalkF) * step(0.45, fract(age * 5.3 + blot));
              col *= 1.0 - uRoadWear.w * sWorn * ecr * mwFar * step(0.05, fray);
              // Frayed rural edges; a crisp one against a kerb.
              float soft = mix(0.35, 0.06, sidewalkF);
              float dE = dEdge + fray * (0.5 + 0.5 * noise) * (1.0 - sidewalkF);
              alpha = smoothstep(0.0, soft + fd, -dE);
            } else if (sIdx < 1.5) {
              col = uGravel * (1.0 + 0.45 * grain);
              col *= 1.0 + 0.7 * uRoadWear.y * (age - 0.5);
              alpha = smoothstep(0.0, 0.9 + fd, -(dEdge + 0.3 * (0.5 + 0.5 * noise)));
            } else {
              // The outer band: a gravel shoulder or a sidewalk with its kerb, out to shoulderW.
              float outerW = shoulderW + fray * (coarse.b - 0.5) * 1.6;
              col = uShoulder * (1.0 + 0.5 * grain);
              if (sidewalkF > 0.5) {
                float kerb = 1.0 - smoothstep(0.15 - 0.5 * fd, 0.15 + 0.5 * fd, dEdge);
                col = mix(uSidewalk * (1.0 + 0.25 * grain), uKerb, kerb);
              }
              float softO = mix(0.5, 0.08, sidewalkF);
              alpha = (1.0 - smoothstep(outerW - softO, outerW + fd, dEdge)) * step(0.02, shoulderW);
            }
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
  material.userData.roadTexPhase = uniforms.uRoadTexPhase.value;
  return material;
}

/**
 * Keeps the road texture fixed to the ground under a floating origin: the phase of the origin's
 * projected coordinates in both lookups, computed in double precision (as setDetailOrigin).
 */
export function setRoadOrigin(material: THREE.Material, originX: number, originY: number): void {
  const phase = material.userData.roadTexPhase as THREE.Vector4 | undefined;
  if (!phase) return;
  const fract = (v: number) => v - Math.floor(v);
  const s = 1 / config.roads.texture.metres;
  const gx = originX * s;
  const gz = -originY * s;
  const c = Math.cos(TEX_TURN) * TEX_SCALE, n = Math.sin(TEX_TURN) * TEX_SCALE;
  // GLSL mat2(c, n, -n, c) is column-major: (c x − n z, n x + c z).
  phase.set(fract(gx), fract(gz), fract(c * gx - n * gz), fract(n * gx + c * gz));
}
