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
];

/** Models, sounds and music. */
export const assetCredits: Credit[] = [
  { name: 'Suzuki Grand Vitara MK2', detail: 'DEMON_SCARY1235, CC BY 4.0, adapted',
    url: 'https://sketchfab.com/3d-models/suzuki-grand-vitara-mk2-2005-2014-4cc735d517124205be5721e42b315443' },
  { name: '1996 Volvo 850 Estate', detail: 'ActsOfDoge, Sketchfab Standard, adapted',
    url: 'https://sketchfab.com/3d-models/1996-volvo-850-estate-465b48cfb4724f2282129a0be1ea4722' },
  { name: 'Car idle (Mini Cooper)', detail: 'seth-m, CC0, adapted for engine loops', url: 'https://freesound.org/people/seth-m/sounds/269771/' },
];
