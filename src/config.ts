/**
 * Central configuration for rendering, terrain streaming, physics, vehicle and camera.
 * Values here are deliberately plain data so they can be tweaked in one place.
 */

import { carSpecs, type CarSpec } from './cars/index.ts';

// Guarded so the module can also be imported by Node-based tests.
const params = new URLSearchParams(typeof location === 'undefined' ? '' : location.search);
const num = (key: string, fallback: number): number => {
  const v = Number(params.get(key));
  return params.has(key) && Number.isFinite(v) ? v : fallback;
};

export const config = {
  /** Terrain region to load: a folder under public/terrain/ (override with ?region=name). */
  region: params.get('region') ?? 'sw',
  terrainBaseUrl: `${import.meta.env?.BASE_URL ?? '/'}terrain/`,

  render: {
    /** Caps devicePixelRatio: high-DPI screens otherwise multiply the fragment cost. */
    maxPixelRatio: num('dpr', 1.5),
    antialias: true,
    fov: 60,
    near: 1.0, // larger near plane = better depth precision far away
    /** Driving starts after at most this long (ms) waiting for the shaders to compile (App.warmShaders). */
    warmTimeoutMs: 3000,
    /** Terrain further away than this (metres) is neither loaded nor drawn (?view=metres). */
    renderDistance: num('view', 14000),
    /** Tone mapping inside the material shaders (?tone=neutral|aces|agx|none), and exposure. */
    toneMapping: (['none', 'neutral', 'aces', 'agx'] as const).find((t) => t === params.get('tone')) ?? 'neutral',
    exposure: num('exposure', 1.0),
    sunDirection: [-0.6, 0.42, 0.68] as const, // towards the sun: low, from the south-west
    sunColor: 0xfff0d8,
    sunIntensity: 2.9,
    skyLightColor: 0xa9c2dc, // soft and pale: shaded slopes stay readable, not black
    groundLightColor: 0x6e6352,
    skyLightIntensity: 2.1,
    /** Haze and sky (see src/render/Atmosphere.ts). Colours are sRGB display values. */
    atmosphere: {
      haze: [0.76, 0.82, 0.87], // distant air, away from the sun
      sunHaze: [0.98, 0.9, 0.76], // distant air towards the sun
      zenith: [0.35, 0.56, 0.82],
      sunDisc: [1.0, 0.96, 0.86],
      /** Extinction per metre at sea level: 1 / density is the visibility scale (here ~17 km). */
      density: num('haze', 6e-5),
      /** Height over which the air thins by a factor e (metres): valleys are hazier than summits. */
      heightScale: 900,
    },
  },

  terrain: {
    /** A tile is split into its four children when the camera is closer than splitFactor × tile size. */
    splitFactor: num('lod', 1.2),
    /** Seconds between level-of-detail re-evaluations. */
    lodUpdateInterval: 0.1,
    /** Tile workers: 2–4 depending on the CPU, leaving cores for the main thread and the browser. */
    workers: Math.min(4, Math.max(2, (typeof navigator === 'undefined' ? 4 : navigator.hardwareConcurrency || 4) - 2)),
    maxConcurrentLoads: 6,
    /** Max new tile meshes uploaded to the GPU per frame (spreads the upload cost). */
    maxMeshUploadsPerFrame: 3,
    /** Number of decoded height tiles kept in memory (meshes are separate and only kept while visible). */
    heightCacheTiles: 500,
    /** Skirt depth = skirtBase + skirtPerMetre × sample spacing. Hides cracks between LODs. */
    skirtBase: 4,
    skirtPerMetre: 1.0,
    /** Floating origin: re-centre when the vehicle (or free camera) is this far (metres, on an
     *  axis) from the scene origin, onto its position rounded to recentreStep metres. */
    recentreDistance: 4000,
    recentreStep: 1000,
    /**
     * Streaming looks ahead when driving fast: terrain, rocks, trees and buildings are chosen
     * around a point this many seconds ahead of the camera along the car's velocity (at most
     * lookaheadMax m), so they load before the car gets there.
     */
    lookaheadSeconds: 2.5,
    lookaheadMax: 160,
  },

  colours: {
    // Restrained, natural palette (sRGB). Blended by elevation and slope in the tile worker.
    lowland: [0.43, 0.53, 0.32], // grass and moss
    upland: [0.52, 0.54, 0.42], // grey-green moss on lava
    highland: [0.52, 0.46, 0.38], // brownish hyaloclastite
    rock: [0.3, 0.27, 0.25], // steep scree and cliffs
    shore: [0.56, 0.53, 0.46],
    snow: [0.93, 0.94, 0.96],
    uplandStart: 120,
    highlandStart: 450,
    snowStart: 1100,
    /** Darkens gullies and lightens ridges (0 = off). */
    curvatureShading: 0.35,
    /** Subtle large-scale brightness variation; also gives a sense of speed on flat ground. */
    variation: 0.16,
    /**
     * Ground under water (heightGrid.ts buildTileMesh): its colour × shallow fades towards deep
     * (sRGB) by exp(-absorb × depth in metres); ground up to wetBand m above the water is
     * darkened by up to wet.
     */
    underwater: { shallow: [0.8, 0.9, 0.88], deep: [0.1, 0.2, 0.23], absorb: 0.45, wetBand: 0.5, wet: 0.3 },
  },

  /**
   * Land-cover colours: the summer palette (sRGB), keyed by the material names in the manifest
   * (pipeline/landcover/*.json). Each entry is [base, alternate]; large-scale noise mixes the two.
   * Stylised rather than photographic. Materials without an entry use the elevation bands above.
   * Further seasons can be added as alternative tables.
   */
  materialColours: {
    // Lake and river beds (seen through the water, tinted by depth): silt and gravel.
    water: [[0.45, 0.42, 0.35], [0.38, 0.37, 0.33]],
    glacier: [[0.9, 0.93, 0.96], [0.82, 0.87, 0.92]],
    gravel: [[0.6, 0.57, 0.5], [0.52, 0.49, 0.43]],
    sand: [[0.34, 0.33, 0.31], [0.42, 0.4, 0.36]], // dark volcanic sand and pumice
    riverbed: [[0.53, 0.53, 0.5], [0.45, 0.45, 0.43]],
    rock: [[0.36, 0.33, 0.3], [0.43, 0.38, 0.33]],
    lava: [[0.29, 0.28, 0.27], [0.36, 0.34, 0.31]],
    moss: [[0.64, 0.66, 0.52], [0.56, 0.63, 0.4]], // grey-green woolly moss on lava
    heath: [[0.42, 0.45, 0.27], [0.49, 0.42, 0.3]], // olive heath with brownish heather
    grass: [[0.43, 0.57, 0.27], [0.5, 0.62, 0.31]],
    farmland: [[0.45, 0.65, 0.26], [0.52, 0.7, 0.3]],
    wetland: [[0.55, 0.57, 0.31], [0.46, 0.5, 0.28]], // yellow-green sedge
    woodland: [[0.24, 0.38, 0.18], [0.29, 0.42, 0.2]],
    lupine: [[0.37, 0.46, 0.31], [0.46, 0.41, 0.58]],
    geothermal: [[0.72, 0.6, 0.42], [0.8, 0.74, 0.64]],
    // Towns: yards, car parks and paving between gardens (the streets are drawn on top): grey to grey-green.
    urban: [[0.5, 0.53, 0.43], [0.57, 0.57, 0.55]],
    shore: [[0.34, 0.33, 0.29], [0.41, 0.39, 0.33]],
  },

  /**
   * Ground detail: one small procedural texture (pipeline/build_detail_textures.py) whose four
   * channels are patterns: [clumps, grain, crags, streaks]. Each material weights the channels;
   * the result modulates the brightness of the ground colour near the camera (?detail=0 = off).
   */
  detail: {
    url: 'textures/detail.bin',
    size: 256,
    /** Metres per texture repeat for the two rotated layers (different sizes hide repetition). */
    scales: [3.1, 17.3] as const,
    /** Maximum brightness change (fraction). */
    strength: num('detail', 0.75),
    /**
     * Lighting relief from the same patterns (a gradient texture built at load time; three extra
     * texture reads near the camera): height in metres of a full pattern swing. 0 = off (?bump=0).
     */
    bump: num('bump', 0.35),
    /** Relief share of the clumps and crags patterns (grain and streaks stay colour only). */
    bumpChannels: [0.5, 1.0] as const,
    /** Relief of the small layer relative to the large one (its slopes are 5.6× steeper). */
    bumpSmall: 0.35,
    /** Distances (metres) over which the small layer fades out, then the large layer. */
    smallFade: [20, 75] as const,
    fadeStart: 200,
    fadeEnd: 1000,
    default: [0.4, 0.3, 0.15, 0.15],
    rock: [0.1, 0.3, 0.9, 0.0],
    materials: {
      water: [0.15, 0.6, 0.1, 0.1],
      glacier: [0.1, 0.15, 0.0, 0.05],
      gravel: [0.1, 0.8, 0.15, 0.0],
      sand: [0.0, 0.35, 0.0, 0.6],
      riverbed: [0.1, 0.7, 0.2, 0.2],
      rock: [0.1, 0.3, 0.9, 0.0],
      lava: [0.3, 0.4, 1.0, 0.0],
      moss: [0.9, 0.15, 0.1, 0.0],
      heath: [0.6, 0.3, 0.0, 0.25],
      grass: [0.3, 0.1, 0.0, 0.7],
      farmland: [0.1, 0.0, 0.0, 0.55],
      wetland: [0.45, 0.1, 0.0, 0.55],
      woodland: [0.9, 0.1, 0.0, 0.1],
      lupine: [0.7, 0.1, 0.0, 0.3],
      geothermal: [0.2, 0.5, 0.35, 0.0],
      urban: [0.35, 0.3, 0.0, 0.2],
      shore: [0.1, 0.6, 0.3, 0.0],
    },
  },

  /**
   * Road ribbons (classes, widths and surfaces come from the manifest's `roads` block). Markings
   * follow Icelandic practice (Reg. 250/2024): white, dashed centre line (3 m line, 9 m gap) on
   * sealed roads at least 5.5 m wide, dashed edge lines (3 m / 3 m) or solid ones on busy main
   * roads; narrow sealed roads have dashed edge lines only; gravel roads are not marked.
   */
  roads: {
    /** Where a carriageway runs straight on into a narrower one (a lane ends), it narrows to it
     *  over this many metres (an Icelandic lane taper is about 1:25). */
    taper: 80,
    /** Circular bends in metres. Limit displacement from the surveyed corner and chord error. */
    bends: { maxTrim: 35, maxOffset: 2.5, chordError: 0.035, maxStepDegrees: 6 },
    /** Ribbons are built for tiles up to this level (0 = 10 m samples); coarser tiles show none (?roadlod=). */
    maxLevel: num('roadlod', 2),
    /** Per class, a lower limit: town streets are a few pixels wide on coarser tiles, and a city
     *  has many of them (level 1 = 20 m samples, about 1.5–2.5 km from the camera). */
    classMaxLevel: { street: 1, street_service: 0, street_gravel: 1 } as Record<string, number>,
    /** Cross-section spacing = max(minSpacing, spacingPerCell × sample spacing). */
    spacingPerCell: 0.2,
    minSpacing: 2,
    /**
     * Height above the terrain surface = lift + liftPerCell × (sample spacing − base spacing), so
     * lift on the base level, where the car drives. The physics surface is the terrain itself: a
     * zero-lift ribbon has the terrain poking through on 0.2 % of its area (pipeline-flattened
     * corridors, 2 m spacing); 3 cm leaves 0.1 %, which the polygon offset hides. The car is
     * drawn this much higher while its wheels are on a road (App), so tyres sit on the asphalt.
     */
    lift: 0.03,
    liftPerCell: 0.008,
    /** Width (metres) beyond the driven surface over which a ribbon fades into the terrain. */
    softEdge: { paved: 0.35, gravel: 0.9, track: 1.0 } as Record<string, number>,
    /** Gravel shoulder drawn beyond the driven edge (metres); the land cover beside roads is
     *  gravel as well (pipeline/roads/*.json, `roadside`). */
    shoulder: { paved: 1.1, gravel: 0.5, track: 0 } as Record<string, number>,
    /** Per class, instead of the surface's shoulder: a pale concrete sidewalk of this width with
     *  a kerb line (town streets from OpenStreetMap), or a plain shoulder width. */
    sidewalk: { street_main: 2.0, street: 1.6 } as Record<string, number>,
    classShoulder: { street_service: 0, street_gravel: 0.3 } as Record<string, number>,
    /** sRGB colours. */
    colours: {
      paved: [0.37, 0.375, 0.38],
      gravel: [0.56, 0.51, 0.44],
      track: [0.48, 0.42, 0.34],
      /** Close to the land-cover gravel (materialColours.gravel), so the shoulder runs into the verge. */
      shoulder: [0.55, 0.535, 0.495],
      sidewalk: [0.64, 0.64, 0.62],
      kerb: [0.5, 0.5, 0.49],
      marking: [0.9, 0.9, 0.86],
    },
    /** Markings per class: full = dashed centre + solid edges, centre = dashed centre + dashed
     *  edges, edges = dashed edges only, wide = double centre + lane lines + solid edges, solid =
     *  solid edges only (one-lane ramps), lanes = solid edges + dashed lane lines, one lane per
     *  4 m (one-way carriageways of divided roads). */
    markings: { motorway: 'wide', trunk_wide: 'wide', trunk: 'full', paved: 'centre', paved_narrow: 'edges', street_main: 'centre', ramp: 'solid', roundabout: 'solid', roundabout_2: 'full', oneway_1: 'lanes', oneway_2: 'lanes', oneway_3: 'lanes' } as Record<string, string>,
    /** Junctions (roads.ts findJunctions): sidewalks, shoulders and edge lines open where another
     *  road joins, with kerbs rounded to this radius (m); the corner is filled with the surface. */
    junctionCorner: 2.5,
    /**
     * Junction shapes (junctions.ts, after osm2streets): where roads meet, each leg is cut back
     * until its edges clear its neighbours', plus a kerb of `cornerRadius` metres (at most
     * `maxTrim` m), and the junction is drawn as one patch with kerb or shoulder strips round its
     * corners. Legs closer than `mergeAngle` degrees meet at a sharp nose; gaps wider than
     * `openAngle` get no rounded corner. Drawn on tiles up to `maxLevel` (coarser tiles keep the
     * ribbons' junction zones); `?junctions=0` turns them off.
     */
    junctions: { on: num('junctions', 1) > 0, cornerRadius: 6, maxTrim: 30, mergeAngle: 30, openAngle: 150, maxLevel: 1 },
    /**
     * Wear. Every road gets its own age from its id (0 new – 1 old): tone = brightness spread
     * between roads; patches = share of 2 × 5 m cells of repaired asphalt on the oldest roads;
     * cracks = darkness of tar-sealed cracks; markings = how patchy the paint gets; crumble = how
     * far (m) the edges fray on rural roads, by surface (town classes: crumbleClass).
     */
    wear: {
      tone: 0.18,
      patches: 0.12,
      cracks: 0.35,
      markings: 0.7,
      crumble: { paved: 0.18, gravel: 0.35, track: 0 } as Record<string, number>,
      crumbleClass: { roundabout: 0, roundabout_2: 0, ramp: 0, street_main: 0, street: 0, street_service: 0.04 } as Record<string, number>,
    },
    /** Draw the surveyed markings (pipeline/build_markings.py) where a road has them; `?marks=0`
     *  draws the shader's own everywhere. */
    surveyedMarkings: num('marks', 1) > 0,
    /** Also the painted shapes of the survey (stop lines, give-way triangles, crossings, arrows,
     *  hatching, text), on the finest tiles only; `?paint=0` leaves them out. */
    paintedMarkings: num('paint', 1) > 0,
    /** Road surfaces as polygons (pipeline/build_surfaces.py) where the region has them, instead of
     *  ribbons and junction shapes (?surf=0 for the ribbons). */
    surfaces: num('surf', 1) > 0,
    /** ... on tiles up to this level (finer polygons than coarse tiles need: ribbons beyond). */
    surfacesMaxLevel: 0,
    /**
     * Photographed paved surface (pipeline/build_road_textures.py: R asphalt, G chip seal, both
     * `metres` per repeat). Two lookups at different scales and angles, in ground coordinates,
     * hide the repeat. `strength` = brightness swing per unit of the pattern (0 turns it off);
     * `chipSeal` = the classes surfaced with chip seal (klæðing, most rural national roads), the
     * others asphalt.
     */
    texture: {
      url: 'textures/road.bin',
      size: 512,
      metres: 2.15,
      strength: num('roadtex', 1.2),
      chipSeal: ['trunk', 'paved', 'paved_narrow'],
    },
  },

  /**
   * Road furniture (src/terrain/furniture.ts), built with the road ribbons on tiles up to
   * maxLevel (0 = 10 m samples, within about 1.5 km): edge posts (vegstikur) beyond the shoulder
   * of the classes listed, every `spacing` metres on both sides, yellow with a black band and
   * reflectors that shine back at the headlights; and guard rails from Vegagerðin's register,
   * kept `clearance` metres beyond the driven edge and solid within collideRadius of the car
   * (src/physics/RailColliders.ts). Colours are sRGB.
   */
  furniture: {
    maxLevel: 0,
    /** Tiles farther than this (m) from the focus draw no furniture: it is sub-pixel there. */
    drawDistance: 1500,
    posts: {
      classes: ['motorway', 'trunk_wide', 'trunk', 'ramp', 'paved', 'paved_narrow', 'gravel', 'gravel_narrow', 'oneway_1', 'oneway_2', 'oneway_3'],
      /** One-way carriageways: posts only on the right of the direction of travel (the median,
       *  with its barrier, is on the left). */
      rightOnly: ['oneway_1', 'oneway_2', 'oneway_3'],
      spacing: 50,
      /** Metres beyond the shoulder (config.roads.shoulder). */
      beyondShoulder: 0.5,
      /** Height, width across the road, depth along it, black band at the top (m). */
      size: [1.0, 0.12, 0.05, 0.25] as [number, number, number, number],
      /** Metres free of posts beyond junction zones and at line ends. */
      gap: 8,
      /** Land cover where no post stands. */
      skip: ['water', 'none'],
      /** No posts in town: this land cover this far out (m) on both sides of the road. */
      town: ['urban'],
      townDistance: 30,
    },
    /** Guard rails (furniture.ts placeRails): sample step, gap to the driven edge, the deepest a
     *  surveyed point inside a carriageway is pushed out (deeper ones are dropped), shortest piece
     *  kept, half width from which a road is a divided one drawn as one line (median rails go on
     *  its centreline) (metres); physics radius and rebuild distance. `oneWay`: classes that carry
     *  one direction (a carriageway of a divided road, a ramp): a median rail is never put on their
     *  centreline, it is kept off them like any rail. */
    rails: { step: 2, clearance: 0.6, maxPush: 2.5, minPiece: 4, medianHalf: 6, collideRadius: 60, rebuildDistance: 10, oneWay: ['oneway_1', 'oneway_2', 'oneway_3', 'ramp', 'roundabout', 'roundabout_2'] },
    /** Brightness of a reflector in the headlights, relative to the lit post. */
    reflectorGain: 40,
    colours: {
      post: [0.92, 0.72, 0.08],
      band: [0.05, 0.05, 0.05],
      reflector: [1.0, 0.96, 0.85],
      steel: [0.66, 0.68, 0.7],
      cable: [0.48, 0.5, 0.52],
      concrete: [0.64, 0.64, 0.61],
      railPost: [0.7, 0.71, 0.72],
    },
  },

  /**
   * Bridges (src/terrain/bridges.ts; spans from pipeline/demtiles/bridges.py), drawn with the road
   * ribbons on every level that draws roads, the small parts (railing posts, hangers) on the base
   * level only. Decks are solid within collideRadius of the car (src/physics/BridgeColliders.ts),
   * rebuilt after it moves rebuildDistance metres. Colours are sRGB.
   */
  bridges: {
    collideRadius: 300,
    rebuildDistance: 40,
    colours: {
      concrete: [0.7, 0.7, 0.67],
      steel: [0.42, 0.48, 0.47],
      railing: [0.72, 0.74, 0.75],
      timber: [0.42, 0.32, 0.22],
      cable: [0.3, 0.31, 0.33],
    },
  },

  /**
   * Retaining walls beside roads (src/terrain/walls.ts; from pipeline/demtiles/roads.py wall_lines),
   * drawn in the furniture mesh with the bridges (no extra draw call) on every level that draws
   * roads, whenever the road files have walls. sink: how far (m) the faces reach below the ground,
   * so they meet it at every level of detail. colour: sRGB concrete (the cap is drawn darker).
   */
  walls: {
    sink: 0.6,
    colour: [0.7, 0.7, 0.67],
  },

  /**
   * Driving surfaces (src/vehicle/Surfaces.ts). A wheel is on a road when its contact point lies
   * within the road's driven half width plus roadMargin; otherwise the land-cover material under
   * it decides. Keys are road surfaces (paved, gravel, track) and land-cover material names; a
   * key used by both (gravel) shares one entry. grip multiplies vehicle.frictionSlip; resist is an
   * extra rolling-resistance coefficient (force = resist · m·g per wheel share, growing with speed
   * as 1 + speed / resistSpeed), so rough ground slows the car down.
   */
  /**
   * Rocks, lava blocks and trees (src/terrain/scatter.ts, src/render/GroundScatter.ts): deterministic per place.
   * Densities are rocks per m² by land-cover material; size = largest dimension (m), skewed to
   * small; moss = share of the top covered; kinds = weights of boulder, slab and jagged block;
   * bury = share of the height below ground (default `bury`; more = lower, easier to drive over).
   * Lava is the rugged one; moss heath and the rest are sunk in and sparser so cars get across.
   * Generation and collision do not depend on the quality setting; only the drawing radius does.
   */
  rocks: {
    chunk: 64,
    cell: 3,
    jitter: 6,
    slopeRock: 0.6, // ~31°
    slopeMax: 1.1, // ~48°
    bury: 0.3,
    sizeSkew: 3.2,
    cluster: 45,
    clusterStrength: 0.85,
    roadMargin: 2.5,
    rules: {
      lava: { density: 0.11, size: [0.3, 2.8], moss: 0.15, kinds: [0.15, 0.25, 1.0], bury: 0.25 },
      moss: { density: 0.032, size: [0.25, 1.1], moss: 0.9, kinds: [0.8, 0.5, 0.2], bury: 0.45 },
      rock: { density: 0.025, size: [0.3, 2.4], moss: 0.15, kinds: [1.0, 0.4, 0.5], bury: 0.35 },
      gravel: { density: 0.003, size: [0.2, 0.9], moss: 0.0, kinds: [1.0, 0.3, 0.1], bury: 0.4 },
      riverbed: { density: 0.015, size: [0.2, 0.8], moss: 0.0, kinds: [1.0, 0.2, 0.0], bury: 0.4 },
      shore: { density: 0.01, size: [0.25, 1.2], moss: 0.0, kinds: [1.0, 0.3, 0.2], bury: 0.4 },
      heath: { density: 0.003, size: [0.3, 1.2], moss: 0.6, kinds: [1.0, 0.4, 0.3], bury: 0.4 },
      geothermal: { density: 0.003, size: [0.3, 1.0], moss: 0.0, kinds: [1.0, 0.3, 0.3] },
      glacier: { density: 0.001, size: [0.4, 1.6], moss: 0.0, kinds: [1.0, 0.2, 0.3] },
      woodland: { density: 0.0015, size: [0.3, 1.2], moss: 0.8, kinds: [1.0, 0.2, 0.2] },
      lupine: { density: 0.0015, size: [0.3, 1.0], moss: 0.4, kinds: [1.0, 0.3, 0.3] },
      grass: { density: 0.0006, size: [0.3, 1.0], moss: 0.5, kinds: [1.0, 0.2, 0.1] },
      wetland: { density: 0.0004, size: [0.3, 0.9], moss: 0.6, kinds: [1.0, 0.2, 0.0] },
      sand: { density: 0.0008, size: [0.3, 1.0], moss: 0.0, kinds: [1.0, 0.3, 0.3] },
    } as Record<string, { density: number; size: readonly [number, number]; moss: number; kinds: readonly [number, number, number]; bury?: number }>,
    /**
     * Trees (same chunks, own grid): downy birch where the land cover is woodland; elsewhere
     * mostly planted, so in gardens, around farms and summer houses (within `settlement` m of a
     * building, `density`), and hardly any in open country (`wild`). Not on lava, steep ground
     * or high up.
     */
    trees: {
      cell: 4,
      maxAltitude: 450,
      slopeMax: 0.7,
      cluster: 30,
      roadMargin: 1.5,
      settlement: 70,
      rules: {
        woodland: { density: 0.016, wild: 0.012, height: [1.5, 6.5], spruce: 0.15 },
        heath: { density: 0.002, wild: 0, height: [1.5, 6], spruce: 0.3 },
        moss: { density: 0.0015, wild: 0, height: [1.5, 6], spruce: 0.4 },
        lupine: { density: 0.003, wild: 0.00003, height: [1.0, 4.5], spruce: 0.3 },
        grass: { density: 0.004, wild: 0.00002, height: [2, 9], spruce: 0.4 },
        farmland: { density: 0.003, wild: 0.00002, height: [2, 10], spruce: 0.5 },
        urban: { density: 0.006, wild: 0.0004, height: [2, 11], spruce: 0.4 },
      } as Record<string, { density: number; wild: number; height: readonly [number, number]; spruce: number }>,
      /**
       * Surveyed trees (crowns on aerial photos and OSM natural=tree; pipeline/build_trees.py,
       * src/render/TreeSurvey.ts): where a photo shows the ground they replace the planted
       * settlement trees above. Height from the crown radius; files load within loadRadius m;
       * `?survey=0` leaves them out.
       */
      survey: { on: num('survey', 1) > 0, heightPerRadius: 2.6, height: [3, 14] as const, maxPerChunk: 160, loadRadius: 2500 },
      /** Drawing radius (m; the quality preset's `trees`, ?trees=); 0 = none. */
      radius: num('trees', 400),
      /** Beyond this distance the low-detail shapes are used. */
      nearDetail: 110,
      /**
       * Small trees snap when the car hits them fast enough instead of stopping it dead: those with
       * a trunk collider radius up to `radius` m (birches up to about 6 m tall, spruces about 5 m).
       * The speed needed (m/s) grows from minSpeed for a sapling to fullSpeed at `radius`; slower,
       * the tree holds. The car loses the momentum it gives the tree (wood `density` kg/m³ × trunk
       * volume × `drag`, which stands for the work of breaking it). The tree falls over the way the
       * car was going, to fallAngle rad, in fallAngle / speed s (0.15 s at least, fallTime at most)
       * and stays down for the session.
       */
      break: { radius: 0.12, minSpeed: 2, fullSpeed: 9, density: 650, drag: 3, fallTime: 0.7, fallAngle: 1.45 },
    },
    /** Rock colour by material (sRGB; varied per rock), moss colour on top. */
    colours: { lava: [0.3, 0.29, 0.28], rock: [0.45, 0.42, 0.39], default: [0.42, 0.41, 0.39] } as Record<string, readonly [number, number, number]>,
    moss: [0.66, 0.69, 0.5] as const,
    /** Drawing radius (m; the quality preset's `rocks`, ?rocks=). */
    radius: num('rocks', 250),
    /** A rock is drawn while the camera is within base + perMetre × size (and the radius). */
    drawBase: 60,
    drawPerMetre: 260,
    /** Beyond this distance the low-detail shapes are used. */
    nearDetail: 70,
    /** Rocks protruding at least minHeight (m) get a convex collider within radius (m) of the car. */
    collide: { minHeight: 0.2, radius: 30 },
    /** A placed or reset vehicle keeps this far (m) from solid rocks. */
    placeClearance: 2.6,
    /** Rocks per draw call at most (instance buffers are allocated once). */
    maxInstances: 24000,
  },

  /**
   * Overlay data (roads, buildings, town ground, street lamps) is loaded per root tile near the
   * camera and dropped again once the camera and car are more than its load radius + `keep` m
   * away, so memory stays bounded on long drives (a margin, so it is not reloaded back and forth).
   */
  overlays: { keep: 3000 },

  surfaces: {
    /** Seconds between surface queries under the wheels. */
    updateInterval: 0.05,
    /** Seconds over which grip and resistance follow a change of surface (avoids jolts). */
    blendTime: 0.2,
    roadMargin: 0.4,
    /** Speed (m/s) at which the rolling resistance has doubled. */
    resistSpeed: 10,
    /** Road files of root tiles within this distance (metres) of the vehicle are loaded. */
    roadLoadRadius: 2000,
    /** Spatial hash cell size for road segments (metres). */
    roadHashCell: 48,
    /** Used where no land cover is known (none, not loaded, unknown name). */
    default: { grip: 0.65, resist: 0.06 },
    table: {
      paved: { grip: 1.0, resist: 0 },
      urban: { grip: 0.95, resist: 0 },
      gravel: { grip: 0.72, resist: 0.02 },
      track: { grip: 0.68, resist: 0.035 },
      rock: { grip: 0.85, resist: 0.05 },
      lava: { grip: 0.75, resist: 0.11 },
      geothermal: { grip: 0.7, resist: 0.05 },
      shore: { grip: 0.62, resist: 0.07 },
      moss: { grip: 0.62, resist: 0.08 },
      heath: { grip: 0.62, resist: 0.06 },
      lupine: { grip: 0.6, resist: 0.07 },
      woodland: { grip: 0.6, resist: 0.1 },
      grass: { grip: 0.58, resist: 0.05 },
      farmland: { grip: 0.58, resist: 0.06 },
      riverbed: { grip: 0.6, resist: 0.07 },
      sand: { grip: 0.5, resist: 0.11 },
      wetland: { grip: 0.45, resist: 0.15 },
      water: { grip: 0.55, resist: 0.04 },
      glacier: { grip: 0.3, resist: 0.02 },
    } as Record<string, { grip: number; resist: number }>,
  },

  /**
   * Car colours offered in the Cars menu (sRGB), besides each car's own ('original'). The Duster's
   * colour is painted into its texture: the shader recolours the texels of its original orange.
   */
  carPaints: [
    { id: 'original', colour: -1, en: 'Original', is: 'Upprunalegur' },
    { id: 'white', colour: 0xf0f1ef, en: 'White', is: 'Hvítur' },
    { id: 'silver', colour: 0xa9aeb2, en: 'Silver', is: 'Silfurgrár' },
    { id: 'black', colour: 0x17181a, en: 'Black', is: 'Svartur' },
    { id: 'red', colour: 0xa3161c, en: 'Red', is: 'Rauður' },
    { id: 'burgundy', colour: 0x6e1428, en: 'Burgundy', is: 'Vínrauður' },
    { id: 'blue', colour: 0x1f3f78, en: 'Blue', is: 'Blár' },
    { id: 'skyblue', colour: 0x6f9fc8, en: 'Light blue', is: 'Ljósblár' },
    { id: 'green', colour: 0x2d5a3a, en: 'Green', is: 'Grænn' },
    { id: 'orange', colour: 0xd0661c, en: 'Orange', is: 'Appelsínugulur' },
    { id: 'yellow', colour: 0xe3b628, en: 'Yellow', is: 'Gulur' },
  ] as { id: string; colour: number; en: string; is: string }[],

  /**
   * Start menu, settings and quality presets (src/ui/). Saved settings override the defaults
   * above; URL parameters (view, lod, dpr, detail, roadlod, quality) override saved settings.
   */
  ui: {
    /** Open on the start menu (?menu=0 drives straight away, as the browser scripts do). */
    menu: params.get('menu') !== '0',
    /** Quality preset for this session (?quality=low|medium|high|auto). */
    quality: params.get('quality'),
    storageKey: 'hringurinn.settings.v1',
    /** View distance (m), LOD split factor, max pixel ratio, ground detail, road level, rock and tree drawing radii (m). */
    presets: {
      low: { view: 8000, lod: 0.8, dpr: 1.0, detail: false, roadlod: 1, rocks: 60, trees: 0, buildings: 1500 },
      medium: { view: 12000, lod: 1.0, dpr: 1.25, detail: true, roadlod: 2, rocks: 250, trees: 400, buildings: 3000 },
      high: { view: 16000, lod: 1.2, dpr: 1.5, detail: true, roadlod: 2, rocks: 500, trees: 800, buildings: 5000 },
    },
    /**
     * Auto quality: averages the GPU time over `window` seconds of driving and steps down above
     * downMs, up below upMs (never back up to a level it stepped down from). Without a GPU timer,
     * an average frame time above frameMsDown steps down.
     */
    auto: { start: 'medium' as 'low' | 'medium' | 'high', downMs: 12, upMs: 5, frameMsDown: 24, window: 10 },
    /** Gamepad stick dead zone and steering response exponent (> 1 = finer near the centre). */
    gamepad: { deadzone: 0.12, steerExponent: 1.4 },
  },

  physics: {
    timestep: 1 / 60,
    maxSubSteps: 5,
    gravity: -9.81,
    /** Terrain colliders exist for base-level tiles within this distance (metres) of the vehicle. */
    colliderRadius: 900,
    /** Colliders are removed only beyond colliderRadius + this margin (avoids add/remove churn). */
    colliderHysteresis: 500,
    /** Seconds a vehicle may stay sunk below sea level before it is put back on the last road. */
    seaResetSeconds: 1.5,
  },

  /**
   * Water: the surface in the tiles' water layer over beds carved in the pipeline
   * (pipeline/water/water.json). Depth under the car (src/vehicle/Water.ts) = surface − ground;
   * each car's wadingMm decides what it can ford.
   */
  water: {
    /** Water surfaces on the tiles (?water=0 leaves them out, to compare; the sea plane stays). */
    draw: num('water', 1) > 0,
    /**
     * River flow (heightGrid.ts buildWaterMesh): m/s = min(maxSpeed, speedPerSlope × slope) +
     * steepSpeed × min(1, slope). Mist rises from samples steeper than mistSteep (the drop to a
     * neighbour per metre), mistParticles per sample.
     */
    flow: { speedPerSlope: 500, maxSpeed: 2.5, steepSpeed: 9, mistSteep: 0.35, mistParticles: 4 },
    /**
     * Look (src/render/WaterMaterial.ts): body colour (sRGB, lit like the terrain), alpha at the
     * shore and in deep water and the depth (m) where it is reached, sky reflection (0–1, times
     * the Fresnel term), sun glint strength and sharpness, wind drift of the ripples (m/s along
     * x and z), and the slope of the large and small ripples. Whitewater: the steepness (drop
     * per metre, see flow) where rapids and falls begin and are full, the foam's colour (sRGB),
     * its pattern size (m) and flow cycle (s).
     */
    look: {
      colour: [0.1, 0.2, 0.22],
      shallowAlpha: 0.25,
      deepAlpha: 0.9,
      alphaDepth: 3,
      reflection: 0.9,
      glint: 1.6,
      glintPower: 220,
      wind: [0.35, 0.2],
      rippleStrength: [0.07, 0.05],
      rapids: [0.015, 0.08],
      falls: [0.25, 0.6],
      foamColour: [0.92, 0.94, 0.95],
      foamScale: 13,
      foamCycle: 1.5,
    },
    /**
     * Spray over falls (WaterMaterial.ts): particle life (s), rise (m), spread (m) and size (m)
     * at full strength, the distance (m) over which it fades out, and its opacity.
     */
    mist: { life: 8, rise: 16, spread: 9, size: 15, near: 900, far: 1500, alpha: 0.24 },
    /** The roar of falls (TerrainManager.fallLoudness, audio/WaterSound.ts): falloff distance and
     *  reach (m), and how fast the mist samples add up to full loudness. */
    roar: { distance: 45, radius: 900, gain: 0.25 },
    /** Below this depth water only changes the surface. */
    minDepth: 0.05,
    /** Extra rolling resistance (in g) at the car's full wading depth; scales with depth. */
    resistAtWading: 0.32,
    /** Speed (m/s) at which the bow wave doubles the water's drag. */
    bowWaveSpeed: 4,
    /** Grip multiplier at the car's full wading depth. */
    gripAtWading: 0.7,
    /** Warn when the water reaches this share of the wading depth. */
    warnShare: 0.75,
    /** Seconds deeper than the wading depth before the engine drowns. */
    stallSeconds: 1.2,
    /** Seconds after drowning before the car is put back on the road. */
    respawnSeconds: 3,
  },

  /** Saving where the car is (App.savePosition): the next visit starts there. ?resume=0 starts at the spawn. */
  save: {
    storageKey: 'hringurinn.save.v1',
    resume: params.get('resume') !== '0',
    /** Seconds between saves. */
    interval: 5,
  },

  /**
   * Time of day and weather (src/render/SkyController.ts). The day colours are config.render's;
   * golden hour and twilight colours below. Elevations in degrees. ?time=<solar hour> and
   * ?weather=<name> override the settings (the browser scripts use them for repeatable light).
   */
  sky: {
    /**
     * Seasons (Settings): the day of the year for the sun's path (172 = midsummer; 45 = mid-February,
     * a low sun all day, about 9½ hours of daylight), snow lying on the ground (0–1) and a grip factor
     * (winter roads and frozen ground). ?season=summer|winter.
     */
    seasons: {
      summer: { dayOfYear: 172, snow: 0, grip: 1 },
      winter: { dayOfYear: 45, snow: 0.92, grip: 0.82 },
    } as Record<string, { dayOfYear: number; snow: number; grip: number }>,
    seasonParam: params.get('season'),
    /**
     * Terrain sun shadows (src/render/SunShadow.ts): grid cells across, cell size (m), rows sampled
     * per frame, re-sampling after the camera moves `recentre` m or every `refreshSeconds`, a new
     * sweep after the sun moves `resweepDegrees`, and the penumbra (m of height below the shadow line).
     */
    shadow: { enabled: params.get('shadows') !== '0', size: 512, cell: 40, rowsPerFrame: 4, recentre: 3000, refreshSeconds: 30, resweepDegrees: 0.3, softness: 14 },
    dayAbove: 18,
    goldenBelow: 4,
    nightBelow: -5,
    sunColour: [1.0, 0.94, 0.85],
    golden: {
      sunColour: [1.0, 0.72, 0.45],
      haze: [0.8, 0.76, 0.74], sunHaze: [1.0, 0.72, 0.48], zenith: [0.3, 0.45, 0.72], sunDisc: [1.0, 0.8, 0.55],
    },
    twilight: {
      sunColour: [0.9, 0.55, 0.45], skyLight: 0.45,
      haze: [0.5, 0.52, 0.62], sunHaze: [0.88, 0.58, 0.5], zenith: [0.16, 0.22, 0.4], sunDisc: [0.9, 0.5, 0.35],
    },
    /**
     * Night (sun below darkBelow; summer nights in Iceland never get there): a dim blue moonlit
     * world, dark enough to feel like night but readable without headlights.
     */
    darkBelow: -13,
    /**
     * Artificial light (lit windows, street lamps, headlights) fades in as the sun sinks from
     * lightsOn[1] to lightsOn[0] degrees, and on dull days: `weather` is the least it gets per
     * weather (cloud, rain and fog darken the day).
     */
    lightsOn: [-6, 1] as const,
    lightsWeather: { clear: 0, cloudy: 0.15, rain: 0.35, fog: 0.4, snow: 0.3 } as Record<string, number>,
    /**
     * Sun and sky light from clear-sky irradiance (SkyController.clearSky: Kasten–Young air mass,
     * Meinel direct beam, Haurwitz global). At the reference elevation, flat ground gets the total
     * light of config.render (sunIntensity · sin(elevation) + skyLightIntensity), split sun : sky
     * = referenceRatio. Elsewhere the total follows the global irradiance to the power `adapt` (the
     * eye adapts) and the split follows the physical one to the power `contrast`, at most
     * `maxRatio`, so shaded slopes stay readable. The sun fades in over `fadeIn` degrees.
     */
    light: { referenceElevation: 25, referenceRatio: 1.1, adapt: 0.35, contrast: 0.5, maxRatio: 2.6, fadeIn: [-1, 3] },
    night: { skyLight: 0.16, haze: [0.13, 0.16, 0.24], sunHaze: [0.15, 0.17, 0.25], zenith: [0.04, 0.06, 0.13] },
    /** Weather: sun and sky light multipliers, haze colour and how much of it, haze density, sun disc. */
    weather: {
      clear: { sun: 1, skyLight: 1, haze: [0.76, 0.82, 0.87], hazeMix: 0, density: 1, sunDisc: 1 },
      cloudy: { sun: 0.28, skyLight: 1.12, haze: [0.7, 0.73, 0.77], hazeMix: 0.75, density: 1.8, sunDisc: 0.04 },
      fog: { sun: 0.2, skyLight: 1.05, haze: [0.78, 0.8, 0.82], hazeMix: 0.95, density: 14, sunDisc: 0 },
      rain: { sun: 0.18, skyLight: 0.95, haze: [0.58, 0.62, 0.66], hazeMix: 0.9, density: 4, sunDisc: 0 },
      snow: { sun: 0.22, skyLight: 1.15, haze: [0.84, 0.86, 0.9], hazeMix: 0.95, density: 6, sunDisc: 0 },
    } as Record<string, { sun: number; skyLight: number; haze: number[]; hazeMix: number; density: number; sunDisc: number }>,
    /** Grip multiplier by weather (wet and snowy ground). */
    grip: { clear: 1, cloudy: 1, fog: 0.97, rain: 0.85, snow: 0.6 } as Record<string, number>,
    /**
     * Wet look: how wet each weather makes the ground (0–1), the colour factor on roads and on the
     * ground when fully wet, and how long getting wet and drying take (seconds, roughly).
     */
    wet: {
      level: { clear: 0, cloudy: 0, fog: 0.3, rain: 1, snow: 0.3 } as Record<string, number>,
      road: [0.6, 0.62, 0.66],
      ground: 0.84,
      wetSeconds: 10,
      drySeconds: 90,
    },
    /** Settled snow in snowfall: cover reached (0–1), seconds to settle and to melt, colour (sRGB). */
    snow: { cover: 0.85, settleSeconds: 60, meltSeconds: 120, colour: [0.9, 0.92, 0.95] },
    precipitation: {
      count: 7000,
      /** Edge of the box around the camera (metres). */
      box: 44,
      rainFall: 8.5, rainLength: 0.32, rainOpacity: 0.26,
      snowFall: 1.1, snowSize: 0.11, snowOpacity: 0.9,
    },
    timeParam: params.get('time'),
    weatherParam: params.get('weather'),
  },

  /** Place names and the discovered list (src/ui/PlaceGuide.ts). */
  places: {
    storageKey: 'hringurinn.discovered.v1',
    /** Seconds between checks of where the car is. */
    checkInterval: 0.4,
    /** Seconds a place name stays on screen. */
    showSeconds: 4.5,
    /** A place's name shows again only after the car has been away this long (seconds). */
    repeatAfter: 180,
  },

  /** The minimap (src/ui/Minimap.ts). */
  minimap: {
    /** CSS pixels across. */
    sizePx: 168,
    /** Metres from the car to the map's edge. */
    radius: 1200,
    /** Background samples across (land cover and hill shading). */
    samples: 64,
    shading: 0.6,
    /** Seconds between redraws. */
    interval: 0.2,
    /** The background is re-sampled after the car moves this far (metres) or after this long (s). */
    resampleDistance: 150,
    resampleSeconds: 3,
    landColour: [0.5, 0.55, 0.45],
    seaColour: [0.25, 0.39, 0.46],
    roadColour: 'rgba(255, 246, 225, 0.9)',
    placeColour: 'rgba(255, 214, 102, 0.95)',
    foundColour: 'rgba(255, 214, 102, 0.95)',
    carColour: '#ff5a3c',
    /** The large map (M a second time): radius (m), background samples, redraw and resampling. */
    large: { radius: 7000, samples: 176, interval: 0.25, resampleDistance: 600, resampleSeconds: 8 },
  },

  /** Cheats (Settings): Alt jumps, a click on the large map moves the car there. */
  cheats: {
    /** Upward speed added by a jump (m/s): about 16 m high. */
    jumpSpeed: 18,
    /** Seconds without crash damage after a jump (the landing). */
    jumpGrace: 6,
  },

  /**
   * Christmas mode (Settings; also switches to winter): a fir tree tied to the roof of every car,
   * far too big for it. The tree is built in metres (src/vehicle/ChristmasTree.ts), then scaled
   * to each car: `length` × its body length, `width` × its body width.
   */
  christmas: {
    /** Tree length as a multiple of the car's body length, and width as one of its width. */
    length: 1.25,
    width: 0.95,
    /** How far the trunk's cut end reaches ahead of the front of the roof (m). */
    frontOverhang: 0.35,
    tree: {
      length: 5, // m, cut end to tip
      radius: 0.8, // m, the widest branches
      squash: 0.78, // height / width of the cross-section (pressed flat by the ropes)
      bareTrunk: 0.3, // m of trunk in front of the lowest branches
      trunkRadius: 0.07,
      tiers: 9,
      branches: 11, // branch tips around each tier
      ropes: [0.12, 0.4, 0.68], // rope bands, as a share of the foliage length from its front
      ropeThickness: 0.022,
      green: 0x2b5e33,
      greenDark: 0x1c4426,
      snow: 0xe6eef2,
      snowAmount: 0.35,
      bark: 0x5a3d24,
      cutWood: 0xd2ad74,
      rope: 0xb9a27a,
    },
  },

  /** Particles thrown up by the wheels (src/render/CarEffects.ts): surfaces that make dust or dark grit. */
  effects: {
    dust: ['gravel', 'track', 'sand', 'riverbed', 'shore', 'geothermal'],
    grit: ['lava', 'rock'],
  },

  /** The edge of the region: a soft barrier that slows the car to a stop. */
  edge: {
    /** Distance (metres) from the edge where the barrier starts. */
    margin: 300,
    /** The car stops this far inside the edge. */
    stopAt: 40,
    /** Braking (1/s) at full strength. */
    damping: 5,
  },

  /**
   * Car health (src/vehicle/Damage.ts, src/render/CarEffects.ts). Damage comes only from impacts
   * on the chassis (the wheels are rays: bumps and potholes go through the suspension).
   */
  damage: {
    /** Contact forces below this (N) are not reported by Rapier at all. */
    eventForceN: 3000,
    /** Velocity change per step (m/s) below which a contact is resting or scraping, not an impact. */
    stepDv: 0.4,
    /** Impacts below this speed change (km/h) do no damage. */
    minImpactKmh: 14,
    /** Damage = scale × (Δv − min)² in m/s, × (referenceKg / mass)^massExponent: heavier cars are sturdier. */
    scale: 0.34,
    referenceKg: 1500,
    massExponent: 1,
    /** Health (of 100) at or below which each stage starts. */
    lightSmoke: 65,
    heavySmoke: 40,
    fire: 15,
    /**
     * One impact doing at least this much damage (health points, before the cap at 0) blows the
     * car up at once, without the fire stage: about 85 km/h into a wall for a Polo, 110 km/h
     * for a Pajero.
     */
    explodeDamage: 160,
    /** Seconds a burning car takes to explode, and from the explosion to the respawn on a road. */
    fireSeconds: 7,
    respawnSeconds: 4,
  },

  /**
   * Night lights (src/render/StreetLights.ts): street lamps at their OpenStreetMap positions
   * (pipeline/build_features.py), lit with config.sky.lightsOn. Files load within `loadRadius` m of
   * the camera. Poles are drawn within `poleRadius` m and their glow (an additive sprite, at least
   * `glow.minPixels` across) within `glowRadius` m. The light they cast is a top-down map around
   * the camera (`pool`: `size` m across in `texels`², redrawn after the camera moves `recentre` m)
   * that every hazed material samples: a pool of `radius` m under each lamp, `intensity` at its
   * centre, falling off as from a lamp `mount` m up. Sodium orange, as Reykjavík's older lamps.
   */
  lights: {
    loadRadius: 3000,
    poleRadius: 900,
    glowRadius: 3000,
    maxInstances: 12000,
    /** Pole height range (m, per lamp by hash) and the arm reaching out over the road (m). */
    height: [7, 10] as const,
    arm: 1.6,
    /** A lamp's arm points at the nearest road centreline within this many metres. */
    roadSearch: 30,
    colour: [1.0, 0.5, 0.17] as const,
    pool: { size: 1024, texels: 512, radius: 20, mount: 8, intensity: 1.1, recentre: 96 },
    glow: { size: 1.6, minPixels: 2.5, intensity: 0.9 },
    /**
     * Headlights at night: a cone (cosines of the inner and outer half angles) from the front of
     * the car, tilted `tilt` rad down, with `range` m to half strength, out to `reach` m.
     */
    headlights: { colour: [1.0, 0.93, 0.8] as const, intensity: 2.2, range: 22, reach: 90, inner: 0.96, outer: 0.84, tilt: 0.06 },
  },

  /**
   * Town ground (src/render/GroundMap.ts): OSM lawns, car parks and gravel lots
   * (pipeline/build_ground.py) and the margins around buildings are drawn into a top-down map
   * `size` m across in `texels`² around the camera, redrawn after it moves `recentre` m; the
   * terrain shader paints the ground from it (fading out over the outer `edge` share of the map).
   * Files load within `loadRadius` m of a root tile.
   */
  ground: {
    size: 1024,
    texels: 1024,
    recentre: 160,
    edge: 0.12,
    loadRadius: 2500,
    /** sRGB colours of the classes. */
    colours: { lawn: [0.37, 0.47, 0.25], paved: [0.44, 0.44, 0.43], gravel: [0.55, 0.52, 0.46] },
    /** Around each building kind: the class and how far it reaches (m): gardens, yards. */
    halo: {
      house: ['lawn', 8], apartments: ['lawn', 16], church: ['lawn', 10], cabin: ['lawn', 5],
      industrial: ['paved', 10], farm: ['none', 0], greenhouse: ['gravel', 4],
    } as Record<string, readonly [string, number]>,
    /** Contact shade at the foot of walls: width (m) and darkening (0–1). */
    contact: { width: 2.0, strength: 0.3 },
  },

  /**
   * Buildings (src/terrain/buildings.ts, src/render/Buildings.ts) from the region's
   * building files (OpenStreetMap footprints, pipeline/build_buildings.py; one per root tile).
   */
  buildings: {
    /** Cell size (m): one mesh (one draw call) and one collider per cell. */
    cell: 512,
    /** Drawing radius (m; the quality preset's `buildings`, ?buildings=). */
    radius: num('buildings', 3000),
    /** A root tile's building file is fetched when the camera or car comes this close to it (m). */
    loadRadius: 4500,
    /** Cells this close to the camera or car are rebuilt from the finest ground heights. */
    fineRadius: 1200,
    /** Cells this close to the vehicle get a triangle-mesh collider. */
    collideRadius: 250,
    buildsPerUpdate: 4,
    /** Rocks and trees keep this far (m) from walls. */
    scatterMargin: 1.5,
    /** sRGB colours; one per building, picked from its id. Icelandic houses: white or pale walls, coloured tin roofs. */
    palette: {
      walls: {
        house: [[0.93, 0.93, 0.91], [0.93, 0.93, 0.91], [0.93, 0.93, 0.91], [0.86, 0.87, 0.86], [0.9, 0.86, 0.74], [0.95, 0.87, 0.55], [0.7, 0.24, 0.2], [0.66, 0.78, 0.84]],
        cabin: [[0.55, 0.38, 0.26], [0.88, 0.88, 0.86], [0.45, 0.33, 0.25], [0.6, 0.26, 0.2]],
        farm: [[0.92, 0.92, 0.9], [0.92, 0.92, 0.9], [0.66, 0.22, 0.18], [0.8, 0.8, 0.78]],
        industrial: [[0.78, 0.78, 0.76], [0.7, 0.71, 0.7], [0.86, 0.84, 0.78], [0.6, 0.64, 0.66]],
        greenhouse: [[0.86, 0.92, 0.9]],
        apartments: [[0.92, 0.92, 0.9], [0.84, 0.84, 0.82], [0.9, 0.86, 0.76]],
        church: [[0.96, 0.96, 0.95]],
      } as Record<string, number[][]>,
      roofs: {
        house: [[0.62, 0.16, 0.14], [0.62, 0.16, 0.14], [0.2, 0.36, 0.26], [0.27, 0.28, 0.3], [0.27, 0.28, 0.3], [0.2, 0.3, 0.5], [0.14, 0.14, 0.15], [0.42, 0.3, 0.22]],
        cabin: [[0.2, 0.22, 0.2], [0.2, 0.36, 0.26], [0.62, 0.16, 0.14], [0.15, 0.15, 0.16]],
        farm: [[0.62, 0.16, 0.14], [0.35, 0.36, 0.37], [0.2, 0.36, 0.26]],
        industrial: [[0.42, 0.43, 0.44], [0.33, 0.34, 0.35], [0.5, 0.5, 0.5]],
        greenhouse: [[0.8, 0.88, 0.86]],
        apartments: [[0.35, 0.36, 0.37], [0.28, 0.29, 0.3]],
        church: [[0.62, 0.16, 0.14]],
      } as Record<string, number[][]>,
      /** Houses clad in corrugated metal are painted: red, yellow, blue, green, white (sRGB). */
      metalHouse: [[0.93, 0.93, 0.91], [0.93, 0.93, 0.91], [0.72, 0.2, 0.17], [0.93, 0.82, 0.42], [0.55, 0.69, 0.79], [0.38, 0.52, 0.42], [0.26, 0.32, 0.42], [0.82, 0.83, 0.8], [0.62, 0.32, 0.26], [0.9, 0.9, 0.84]],
      /** Window style per kind: an index into `windows` below, from 1 (greenhouses: none). */
      windows: { house: 1, cabin: 1, apartments: 2, farm: 3, industrial: 3, church: 4 } as Record<string, number>,
      /**
       * Wall cladding of buildings without a building:material tag, per kind: [cladding, weight],
       * cladding 1 corrugated metal (bárujárn), 2 plaster, 3 concrete panels, 4 timber boards,
       * 5 brick, 6 glass (src/terrain/buildings.ts CLADDINGS).
       */
      cladding: {
        house: [[1, 0.4], [2, 0.45], [4, 0.15]],
        cabin: [[4, 0.75], [1, 0.25]],
        farm: [[1, 0.7], [2, 0.2], [4, 0.1]],
        industrial: [[1, 0.5], [3, 0.4], [2, 0.1]],
        greenhouse: [[6, 1]],
        apartments: [[2, 0.55], [3, 0.4], [1, 0.05]],
        church: [[2, 0.8], [1, 0.2]],
      } as Record<string, number[][]>,
    },
    /**
     * Facade detail drawn in the building shader (no textures): corrugation (pitch and normal
     * tilt, m), concrete panel size (m), timber board height (m), the plinth (height, sRGB colour),
     * contact shading near the ground (darkest factor, height in m), and the fade of fine detail
     * with distance (metres per pixel at which it is gone).
     */
    skin: {
      corrugation: { pitch: 0.09, tilt: 0.28 },
      panel: [3.0, 2.9],
      board: 0.2,
      plinth: { height: 0.45, colour: [0.5, 0.5, 0.49] },
      contact: { min: 0.6, height: 1.8 },
      fade: 0.05,
    },
    /**
     * Shop fronts (OSM shops and cafés in the building): the ground storey of that wall becomes
     * glass in panels with a sign band above, lit after dusk (share of shops lit, colour, intensity).
     */
    shops: {
      panel: 2.2,
      signs: [[0.12, 0.13, 0.14], [0.45, 0.08, 0.07], [0.08, 0.2, 0.14], [0.1, 0.14, 0.3], [0.9, 0.9, 0.88], [0.55, 0.35, 0.12]],
      glass: [0.2, 0.25, 0.28],
      lit: { share: 0.85, colour: [1.0, 0.82, 0.6], intensity: 0.7 },
    },
    /** Greenhouses glow under their grow lights after dusk (sodium orange; linear RGB). */
    growLight: [1.0, 0.55, 0.2],
    /**
     * Window styles (shader pattern, no texture): storey height, sill and head height in the
     * storey, spacing and width (m). The pattern fades to an average tone where windows get
     * smaller than about `fade` metres per pixel.
     */
    windows: {
      styles: [
        [2.8, 0.9, 2.1, 3.2, 1.3], // house, cabin
        [2.9, 0.8, 2.2, 2.6, 1.5], // apartments
        [4.0, 1.6, 2.4, 6.0, 1.6], // farm and industrial: one row, far apart
        [6.0, 1.4, 4.6, 3.5, 1.0], // church: tall and narrow
      ],
      /** Door per style, in the middle of the longest wall: width, height (m), colour (sRGB). */
      doors: [
        [1.0, 2.1, 0.33, 0.22, 0.15], // house, cabin: dark wood
        [1.4, 2.2, 0.3, 0.3, 0.32], // apartments
        [3.0, 3.0, 0.72, 0.73, 0.72], // farm and industrial: a wide grey door
        [1.4, 2.8, 0.33, 0.22, 0.15], // church
      ],
      /** Glass and frame colours (sRGB); frame width (m) around the glass. */
      glass: [0.3, 0.37, 0.43],
      frameColour: [0.94, 0.94, 0.92],
      frame: 0.08,
      fade: 0.45,
      /**
       * Lit windows after dusk (config.sky.lightsOn): the share of windows lit at each solar hour
       * (0–23, interpolated), each picking one of the lamp colours (linear RGB) by its hash, at
       * `intensity` with a ±`vary` brightness spread. Far away, walls glow at the average.
       */
      lit: {
        share: [0.16, 0.1, 0.07, 0.06, 0.06, 0.09, 0.22, 0.34, 0.3, 0.2, 0.16, 0.15, 0.15, 0.15, 0.16, 0.2, 0.3, 0.42, 0.52, 0.58, 0.6, 0.55, 0.42, 0.26],
        colours: [[1.0, 0.62, 0.3], [1.0, 0.74, 0.45], [0.95, 0.86, 0.7], [0.62, 0.72, 1.0]],
        intensity: 1.15,
        vary: 0.35,
      },
    },
  },

  /**
   * Vehicle physics shared by every car. Each car's own figures (power, weight, drivetrain,
   * tyres, suspension, model dimensions) are in src/cars/<id>.ts; see `cars` below.
   */
  vehicle: {
    /** Driver added to each car's kerb weight (kg). */
    driverKg: 75,
    /**
     * Car models (src/vehicle/VehicleView.ts): a dark underbody panel closes the body shell from
     * below (the models have none), so gaps between panels never show the ground through the car.
     * Height above the lowest point of the body, inset from the wheels and from the car's ends (m).
     */
    underbody: { colour: 0x1b1c1e, lift: 0.06, wheelInset: 0.04, endInset: 0.3 },
    wheelY: -0.12,
    suspensionRestLength: 0.36,
    suspensionCompression: 4.5,
    suspensionRelaxation: 3.0,
    maxSuspensionForce: 60000,
    /** Rapier friction limit on asphalt for a tyre with tyreGrip 1 (multiplied by surface and tyre grip). */
    frictionSlip: 2.0,
    sideFrictionStiffness: 1.0,
    /** Share of engine power that reaches the wheels. */
    drivelineEfficiency: 0.9,
    /** Traction control: the drive force per driven wheel stays below this × grip × its share of the weight. */
    tractionLimit: 1.0,
    /** Rolling resistance coefficient on asphalt (soft ground adds config.surfaces resist). */
    rollingResistance: 0.012,
    /** Air density (kg/m³). */
    airDensity: 1.225,
    /**
     * Centre-of-gravity heights are scaled by this: Rapier's ray-cast vehicle applies the side
     * forces at the contact patch with no roll-influence setting, so real heights roll cars over
     * in ordinary bends. The order between the cars is kept.
     */
    cogScale: 0.5,
    /** Reverse pull (g) and reverse speed limit. */
    reverseG: 0.35,
    maxReverseKmh: 25,
    /** Speed limit in low range = top speed / ratio × this. */
    lowRangeSpeedFactor: 0.6,
    /** Search radii (m) for the nearest road when resetting to a road (B). */
    /** Roads at least this half-width get the car in the right-hand lane when it is put on them. */
    laneMinHalfWidth: 2.5,
    /** A first drive (no saved position) starts on the nearest road within this many metres. */
    spawnRoadRadius: 400,
    roadResetRadii: [60, 300, 1500],
    /** Low range can be switched only below this speed (km/h). */
    lowRangeSwitchKmh: 10,
    /** Rear-wheel handbrake, brake that holds the car when stopped, engine braking (g). */
    handbrakeG: 1.5,
    holdBrakeG: 0.8,
    engineBrakeG: 0.04,
    /** Global speed limit for testing (km/h); each car stops at its own top speed. */
    maxSpeedKmh: num('vmax', 400),
    windows: 0x253647,
    lenses: 0xc3d2de,
    lensOpacity: 0.32,
    tailLenses: 0xb00915,
    tailOpacity: 0.68,
    maxSteer: 0.55, // radians at standstill
    steerAtSpeed: 0.12, // radians at steerFadeKmh and above
    steerFadeKmh: 140, // steering narrows from maxSteer to steerAtSpeed up to this speed
    steerRate: 2.6, // rad/s towards the target steering angle
    angularDamping: 0.6,
    /**
     * Steering in the air (after `delay` s with no wheel on the ground): A/D turn the car about the
     * vertical at up to yawAccel / damping rad/s, and the spin about the vertical slows (damping
     * per second; pitch and roll keep the normal angular damping).
     */
    air: { delay: 0.15, yawAccel: 1.5, damping: 2.2 },
    /**
     * Rolling an overturned car back (as in the old open-world driving games): with the car's up
     * axis less than maxUp above the horizontal and the speed under maxSpeed (m/s), A/D roll it
     * about its length at up to rollAccel (rad/s²) and W/S tip it end over end at pitchAccel; the
     * rate in that direction is damped (per second), capping it at accel / damping.
     */
    flip: { maxUp: 0.5, maxSpeed: 4, rollAccel: 20, pitchAccel: 14, damping: 4 },
    spawnHeightAboveGround: 1.5,
  },

  camera: {
    distance: 9,
    height: 3.2,
    lookAtHeight: 1.2,
    positionSharpness: 5, // higher = tighter follow (1/s)
    yawSharpness: 3.5,
    terrainClearance: 1.2,
    lookAhead: 0, // metres past the car that the camera looks at
    /** Zoom range (distance from the pivot, metres). */
    minDistance: 4,
    maxDistance: 40,
    /** Mouse look and zoom (chase and drone orbit the car; the hood view looks around). */
    orbit: {
      /** Look speed with the pointer locked (mouse look) and when dragging without a lock. */
      lockedRadiansPerPixel: 0.0025,
      radiansPerPixel: 0.005,
      /** Multiplies both (a player setting, src/ui/settings.ts). */
      sensitivity: 1,
      /** Invert the vertical orbit direction (a player setting, src/ui/settings.ts). */
      invertY: false,
      /** Total pitch range of the chase and drone cameras (radians above the horizontal). */
      minPitch: -0.05,
      maxPitch: 1.35,
      /** Zoom factor = exp(wheel pixels × zoomPerPixel); one wheel notch is ~100 px. */
      zoomPerPixel: 0.0015,
      zoomSharpness: 10,
      /** Position follow sharpness while the mouse moves (tight, so dragging feels direct). */
      dragSharpness: 25,
      /** Seconds without input before the view eases back behind the car, and how fast (1/s).
       *  Only while driving faster than returnMinSpeed (m/s): when stopped the view stays put. */
      returnDelay: 2,
      returnSharpness: 1.5,
      returnMinSpeed: 1.5,
      /** Look into turns: yaw (radians) at full steering, reached from turnLookSpeed (m/s) up,
       *  and how fast it follows the steering (1/s). */
      turnLook: 0.22,
      turnLookSpeed: 12,
      turnLookSharpness: 2.5,
    },
    /** Drone: high, slow and smooth, looking down the road ahead. */
    drone: {
      distance: 22,
      height: 12,
      lookAtHeight: 0,
      lookAhead: 20,
      positionSharpness: 2.5,
      yawSharpness: 1.2,
      minDistance: 10,
      maxDistance: 160,
      fov: 50,
    },
    /** Hood: fixed to the chassis (offset in the chassis frame: +x left, +y up, +z forward).
     *  On the bonnet: car parts closer than the near plane (render.near) are not drawn. */
    hood: {
      offset: [0, 0.75, 1.25] as const,
      pitch: -0.05, // radians; slightly down
      rotationSharpness: 12, // smoothing of the orientation (1/s)
      maxLookPitch: 0.7,
      fov: 70,
      near: 1.0, // near plane in this view only (render.near elsewhere)
    },
  },

  /**
   * Sound (src/audio/): procedural Web Audio, started by the first key press or click (browser
   * autoplay policy). Volumes are linear gains, 0–1 (?volume= sets the master, ?mute=1 starts
   * muted).
   */
  audio: {
    volume: { master: num('volume', 0.6), effects: 1, engine: 0.32, tyres: 0.28, wind: 0.15, water: 0.5, radio: 0.55 },
    muted: params.get('mute') === '1',
    /**
     * Horn (H, or the left stick pressed): two tones like a car's twin electric horns, buzzy
     * (sawtooth through a band-pass), with a short attack and release.
     */
    horn: { tones: [415, 498], level: 0.16, bandHz: 1800, q: 0.9, attack: 0.015, release: 0.07 },
    /** Seconds between sound parameter updates; AudioParam automation smooths in between. */
    updateInterval: 0.05,
    /** Virtual engine and automatic gearbox: the engine pitch follows rpm. */
    engine: {
      idleRpm: 850,
      loopRpm: [850, 1250, 1850, 2700, 4000, 6200],
      redlineRpm: 6200,
      /** Extra rpm from full throttle while the clutch slips (first gear, pulling away). */
      launchRpm: 1700,
      /** Top speed of each forward gear (km/h). Shifts up at upshift × the gear's top speed and
       *  down below downshift × the lower gear's top speed. */
      gearTopKmh: [45, 80, 118, 158, 198, 240],
      reverseTopKmh: 32,
      upshift: 0.88,
      downshift: 0.68,
      /** Seconds for rpm to follow a change (smooths shifts). */
      rpmTime: 0.12,
      /** Firing pulses per revolution (a four-cylinder four-stroke fires twice per revolution). */
      firingPerRev: 2,
    },
    /** Tyre sound per driving surface (config.surfaces keys); other surfaces use 'offroad'. */
    surfaceSound: {
      paved: 'asphalt',
      urban: 'asphalt',
      gravel: 'gravel',
      track: 'gravel',
      riverbed: 'gravel',
      shore: 'gravel',
      geothermal: 'gravel',
      glacier: 'gravel',
    } as Record<string, 'asphalt' | 'gravel' | 'offroad'>,
    radio: {
      /** The built-in generative station (src/audio/AmbientStation.ts, loaded when first tuned). */
      ambientName: 'Hringurinn FM',
      /** Seconds the station name stays on screen. */
      messageSeconds: 2.5,
      /** Seconds to wait for a station to start before saying it is unavailable. */
      startTimeout: 12,
      /**
       * Live Icelandic stations after the built-in one, played straight from the broadcasters'
       * own public streams (never proxied or re-hosted). Each was checked on 2026-12-23 to answer
       * over HTTPS with CORS headers (needed to mix it through the radio volume). 'audio' = an
       * Icecast MP3/AAC stream; 'hls' = HLS, played natively (Safari) or with hls.js (loaded
       * only when such a station is tuned). The owner allowed RÚV and other Icelandic stations.
       */
      stations: [
        { name: 'RÚV Rás 1', url: 'https://ruv-radio-live.akamaized.net/streymi/ras1/ras1.m3u8', type: 'hls', credit: 'RÚV (Ríkisútvarpið)' },
        { name: 'RÚV Rás 2', url: 'https://ruv-radio-live.akamaized.net/streymi/ras2/ras2.m3u8', type: 'hls', credit: 'RÚV (Ríkisútvarpið)' },
        { name: 'RÚV Rondó', url: 'https://ruv-radio-live.akamaized.net/streymi/rondo/rondo.m3u8', type: 'hls', credit: 'RÚV (Ríkisútvarpið)' },
        { name: 'Bylgjan', url: 'https://icecast.visir.is/orbbylgjan.aac', type: 'audio', credit: 'Sýn / Vísir' },
        { name: 'Létt Bylgjan', url: 'https://icecast.visir.is/orbLettBylgjan.aac', type: 'audio', credit: 'Sýn / Vísir' },
        { name: 'FM957', url: 'https://icecast.visir.is/orbFm957.aac', type: 'audio', credit: 'Sýn / Vísir' },
        { name: 'X977', url: 'https://icecast.visir.is/orbXid.aac', type: 'audio', credit: 'Sýn / Vísir' },
      ] as { name: string; url: string; type: 'hls' | 'audio'; credit?: string }[],
    },
  },
};

export type Config = typeof config;

/** The selectable cars: shared vehicle settings plus each car's own file (src/cars/). */
export const cars = Object.fromEntries(
  Object.entries(carSpecs).map(([id, spec]) => [id, { ...config.vehicle, ...spec }]),
) as { [K in keyof typeof carSpecs]: typeof config.vehicle & CarSpec };
export type CarId = keyof typeof cars;
