// 1996 Volvo 850 Estate by ActsOfDoge (Sketchfab; licence held by the owner).
// Low poly with an interior and a texture atlas. The cabin (seats, interior) and one hidden mirror
// part are dropped. The black trim (bumpers, seals, pillars) gets a flat colour: its atlas puts
// white texels next to the panel-seam strips, which bled into light lines along every seam. The
// lights and badges keep their textures (WebP).
import { Matrix4 } from 'three';

// Source: forward = -z, left = -x, metres; turned half a revolution into the car frame.
export default {
  id: 'volvo',
  input: '1996_volvo_850_estate.glb',
  frame: new Matrix4().makeRotationY(Math.PI),
  include: (path) => !/\/(seats|interior|mirror_)[^/]*\/[^/]*$/.test(path),
  wheels: {
    centres: { FL: [0.751, 0.311, 1.437], FR: [-0.751, 0.311, 1.437], BL: [0.751, 0.311, -1.236], BR: [-0.751, 0.311, -1.236] },
    radius: 0.33,
    width: 0.26,
  },
  classify({ matName }) {
    const m = matName;
    if (m === 'mat_0006_body') return { group: 'paint' };
    if (m === 'mat_0012_glass_ex') return { group: 'windows' };
    if (m === 'mat_0011_glass_ex') return { group: 'trim', colour: 0x11171c };
    if (/lights$/.test(m) || m === 'mat_0009_base.001') return { group: m.replace(/^mat_\d+_/, ''), texture: true };
    if (/black_s$/.test(m)) return { group: 'trim', colour: 0x2a2826 };
    if (m === 'mat_0002_under_j') return { group: 'trim', colour: 0x24252a };
    if (/chrom/.test(m)) return { group: 'trim', colour: 0xc0c4c6 };
    if (/rotor/.test(m)) return { group: 'wheel', colour: 0x505256 };
    if (/tire/.test(m)) return { group: 'wheel', colour: 0x222328 };
    if (m === 'mat_0000_wheel') return { group: 'wheel', colour: 0xc0c4c6 };
    return { group: 'trim', colour: 0x2a2826 };
  },
  textureSize: 512,
};
