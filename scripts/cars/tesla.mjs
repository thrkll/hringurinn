// 2023 Tesla Model S Plaid by twr422, CC BY 4.0:
// https://sketchfab.com/3d-models/2023-tesla-model-s-plaid-2f23bc6da9d84630997ae3927469b5ca
// Already in metres with +z forward and +x left (the chassis frame). The cabin, shadow plane,
// number plates and inner glass are dropped (the rear window, Trunk_Body_Glass, is kept: an
// unanchored pattern once dropped it and left a hole into the empty boot); colours replace the textures; ~210k → ~45k triangles.
import { Matrix4 } from 'three';

const corner = { LF: 'FL', RF: 'FR', LB: 'BL', RB: 'BR' };
export default {
  id: 'tesla',
  input: '2023_tesla_model_s_plaid.glb',
  frame: new Matrix4(),
  include: (path) =>
    !/CarShadow|_Internal|_Stents|Body_Cloth|Body_Leather|_Leather|Body_Int|SeatBack|Body_Plate|Trunk_Body_Plate|(?:^|\/)Body_Glass|Logo_Glass|\/[^/]*\uFFFD/.test(path) &&
    !/[^\x20-\x7E]/.test(path.split('/').slice(-2).join('/')),
  classify({ matName, path }) {
    const wheel = /Wheel_(LF|RF|LB|RB)_([A-Za-z]+)/.exec(path.split('/').slice(-2).join('/'));
    if (wheel) {
      const k = corner[wheel[1]];
      if (wheel[2].startsWith('Caliper')) return { group: `brake${k}`, colour: 0xb3141b };
      if (wheel[2].startsWith('Tire')) return { group: `wheel${k}`, colour: 0x1c1d1f };
      if (wheel[2].startsWith('Disc')) return { group: `wheel${k}`, colour: 0x6e7174 };
      return { group: `wheel${k}`, colour: 0x3b3f44 }; // dark grey Tempest rims
    }
    if (/Lamp_Glass/.test(path) && !/Trunk/.test(path)) return { group: 'lenses' };
    if (/Trunk_Lamp_Glass|RearBumper_Glass/.test(path)) return { group: 'tailLenses' };
    if (/Trunk_Lamp_Int/.test(path)) return { group: 'trim', colour: 0x8c0c12 };
    if (/Lamp_Int/.test(path)) return { group: 'trim', colour: 0xc9ced3 };
    if (matName === 'Car_Glass') return { group: 'windows' };
    if (matName === 'Car_Paint') return { group: 'paint' };
    if (matName === 'M_Chrome' || matName === 'M_Chrome04') return { group: 'trim', colour: 0x9ea4a8 };
    if (matName === 'M_Int') return null;
    return { group: 'trim', colour: 0x16181b }; // black plastic trim
  },
  simplify: 0.25,
  simplifyError: 0.0015,
};
