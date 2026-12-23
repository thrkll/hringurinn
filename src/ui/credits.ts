/**
 * Credits beyond the data sources (which come from the terrain manifest): libraries and assets.
 * Add an entry here for every new library, model, sound or music track.
 */

export interface Credit {
  name: string;
  detail: string;
  url: string;
}

export const softwareCredits: Credit[] = [
  { name: 'three.js', detail: 'MIT licence', url: 'https://threejs.org/' },
  { name: 'Rapier physics', detail: 'Apache-2.0 licence, Dimforge', url: 'https://rapier.rs/' },
  { name: 'proj4js', detail: 'MIT licence', url: 'https://github.com/proj4js/proj4js' },
  { name: 'Vite', detail: 'MIT licence', url: 'https://vite.dev/' },
  { name: 'hls.js', detail: 'Apache-2.0 licence (radio streams)', url: 'https://github.com/video-dev/hls.js' },
];

/** Live radio: played straight from the broadcasters' own public streams, never proxied or stored. */
export const radioCredits: Credit[] = [
  { name: 'RÚV (Ríkisútvarpið)', detail: 'Rás 1, Rás 2 and Rondó, live public streams', url: 'https://www.ruv.is/' },
  { name: 'Sýn / Vísir', detail: 'Bylgjan, Létt Bylgjan, FM957 and X977, live public streams', url: 'https://www.visir.is/' },
];

/** Models, sounds and music. */
export const assetCredits: Credit[] = [
  { name: 'Volkswagen Polo GTI Mk5 Typ 6R 2012', detail: 'giuffrida.rosario, CC BY 4.0, adapted',
    url: 'https://sketchfab.com/3d-models/volkswagen-polo-gti-mk5-typ-6r-2012-021de920b682415c9de3737154cddedb' },
  { name: 'Suzuki Grand Vitara MK2', detail: 'DEMON_SCARY1235, CC BY 4.0, adapted',
    url: 'https://sketchfab.com/3d-models/suzuki-grand-vitara-mk2-2005-2014-4cc735d517124205be5721e42b315443' },
  { name: '1996 Volvo 850 Estate', detail: 'ActsOfDoge, Sketchfab Standard, adapted',
    url: 'https://sketchfab.com/3d-models/1996-volvo-850-estate-465b48cfb4724f2282129a0be1ea4722' },
  { name: 'Dacia Duster Low Poly', detail: 'Danut_Stanciu, CC BY 4.0, adapted',
    url: 'https://sketchfab.com/3d-models/dacia-duster-low-poly-ea275644cd634593b6a97eacf0ede405' },
  { name: '2023 Tesla Model S Plaid', detail: 'twr422, CC BY 4.0, adapted',
    url: 'https://sketchfab.com/3d-models/2023-tesla-model-s-plaid-2f23bc6da9d84630997ae3927469b5ca' },
  { name: 'Mitsubishi Pajero MK4 2006-2021', detail: 'Mercedesiarz_2025, CC BY 4.0, adapted (generated tyres)',
    url: 'https://sketchfab.com/3d-models/mitsubishi-pajero-mk4-2006-2021-c21994c767b34212b5ad8bcb80bb7ffb' },
  { name: 'Car idle (Mini Cooper)', detail: 'seth-m, CC0, adapted for engine loops', url: 'https://freesound.org/people/seth-m/sounds/269771/' },
];
