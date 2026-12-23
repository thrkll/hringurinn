// Dacia Duster (2nd generation, 2018–2024) by Danut_Stanciu, CC BY 4.0:
// https://sketchfab.com/3d-models/dacia-duster-low-poly-ea275644cd634593b6a97eacf0ede405
// A low-poly model with painted-on detail: the body, trim and wheels keep their textures (WebP).
// The wheels are merged into the trim mesh and are cut out by cylinders.
import { Matrix4, Vector3 } from 'three';

// Source: forward = +x, left = -z, metres, 4.23 m long. Real length 4.341 m.
const scale = 4.341 / 4.229;
export default {
  id: 'duster',
  input: 'dacia_duster_low_poly.glb',
  frame: new Matrix4().makeRotationY(-Math.PI / 2).scale(new Vector3(scale, scale, scale)),
  include: () => true,
  // Wheel cylinders in the car frame (measured from the merged mesh, scripts/_wheelscan.mjs).
  wheels: {
    centres: { FL: [0.758, 0.378, 1.092], FR: [-0.758, 0.378, 1.092], BL: [0.758, 0.378, -1.579], BR: [-0.758, 0.378, -1.579] },
    radius: 0.375,
    width: 0.3,
  },
  classify({ matName }) {
    switch (matName) {
      case 'UV_int':
        return null; // the cabin is hidden behind tinted glass
      case 'UV_glass_clear':
        return { group: 'windows' };
      case 'UV_glass_red':
      case 'Taillight':
        return { group: 'tailLenses' };
      case 'Headlight':
      case 'Foglight':
      case 'Reverselight':
        return { group: 'lenses' };
      case 'material':
        return { group: 'wheel', texture: true }; // wheels cut out; the rest stays textured trim
      default:
        return { group: matName, texture: true }; // UV_body, UV_body_mir_cap
    }
  },
  textureSize: 1024,
};
