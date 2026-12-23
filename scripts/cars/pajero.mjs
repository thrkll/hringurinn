// Mitsubishi Pajero IV (2006–2021, long wheelbase) by Mercedesiarz_2025, CC BY 4.0:
// https://sketchfab.com/3d-models/mitsubishi-pajero-mk4-2006-2021-c21994c767b34212b5ad8bcb80bb7ffb
// A game-mod model with alternative parts (race/wide bumpers, engines, suspensions) laid out
// around the car: only the standard road configuration is kept. The model has no textures and
// grey materials, so colours come from the material names. The sunroof glass is the tinted
// (toner) copy: the plain one is modelled in the open position, floating above the roof. It supplies rims only: tyres
// (265/65 R17, 0.78 m) are generated.
import { Matrix4 } from 'three';

const skip = /(?<!panoramic_glass_)toner|panoramic_glass(?!_toner)|_race|_wide|_OLD|antichrome|zashit|bumper_b_F|hood_b|Camera|_EV\b|turbo|intake|torsionbeam|carpet|seats|steering|tierod|wishbone|upperarm|trailingarm|toelink|swaybar|subframe|strut|spring|shock|radsupport|radiator|radfan|podfilter|lowerarm|transmission|transfercase|engine|exhaust|logo|pajerik_wheel2|hub_|halfshaft|fueltank|diff_|sunviser|driveshaft|vivace_mechanical/;
const centres = { FL: [0.79, 0.36, 1.36], FR: [-0.79, 0.36, 1.36], BL: [0.79, 0.36, -1.33], BR: [-0.79, 0.36, -1.33] };
export default {
  id: 'pajero',
  input: 'mitsubishi_pajero_mk4_2006-2021.glb',
  frame: new Matrix4(),
  include: (path) => !skip.test(path),
  cloneWheel: { from: /pajerik_wheel1\//, centres, sourceSide: 1 },
  tyres: {
    colour: 0x1c1d1f,
    // [radius, axial offset] from the inner bead round the tread to the outer bead (metres).
    profile: [[0.245, -0.125], [0.33, -0.134], [0.372, -0.126], [0.388, -0.095], [0.388, 0.095], [0.372, 0.126], [0.33, 0.134], [0.245, 0.125]],
    segments: 32,
  },
  classify({ matName, path }) {
    const m = matName;
    if (/pajerik_wheel1/.test(path)) return { group: 'wheel', colour: /torpedka/.test(m) ? 0x2a2c2f : 0xb9bec2 }; // silver alloy rims
    if (/headlightglass/.test(path)) return { group: 'lenses' };
    if (/taillightsglass/.test(path)) return { group: 'tailLenses' };
    if (/glass/.test(m)) return { group: 'windows' };
    if (m === 'pajerik_paint' || m.startsWith('kuzov')) return { group: 'paint' };
    if (/taillight|brakelight/.test(m)) return { group: 'trim', colour: 0xa3121a };
    if (/signal/.test(m)) return { group: 'trim', colour: 0xe08a26 };
    if (/beam|halogen|reverselight/.test(m)) return { group: 'trim', colour: 0xd9dde0 };
    if (/chrome|mirror|logistik|str\b|pribka/.test(m)) return { group: 'trim', colour: 0x9aa0a5 };
    return { group: 'trim', colour: 0x202225 }; // black plastic, rubber, underbody
  },
  simplify: 0.45,
  simplifyError: 0.0015,
};
