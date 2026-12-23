import * as THREE from 'three';
import parts from './estateData.ts';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

// The estate is shipped as batched game geometry with baked trim colours and two texture maps.
export async function loadEstate(): Promise<THREE.Group> {
  await MeshoptDecoder.ready;
  const group = new THREE.Group();
  const bytes = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  for (const part of parts) {
    const buffer = new Uint8Array(part.count * 36);
    const indices = new Uint8Array(part.length * 4);
    MeshoptDecoder.decodeGltfBuffer(buffer, part.count, 36, bytes(part.vertices), 'ATTRIBUTES');
    MeshoptDecoder.decodeGltfBuffer(indices, part.length, 4, bytes(part.indices), 'TRIANGLES');
    const data = new THREE.InterleavedBuffer(new Float32Array(buffer.buffer), 9);
    const geometry = new THREE.BufferGeometry();
    geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(indices.buffer), 1));
    geometry.setAttribute('position', new THREE.InterleavedBufferAttribute(data, 3, 0));
    geometry.setAttribute('normal', new THREE.InterleavedBufferAttribute(data, 3, 3));
    geometry.setAttribute(part.texture ? 'uv' : 'color', new THREE.InterleavedBufferAttribute(data, part.texture ? 2 : 3, 6));
    const mesh = new THREE.Mesh(geometry);
    mesh.name = part.name;
    if (part.texture) {
      const map = await new THREE.TextureLoader().loadAsync('data:image/png;base64,' + part.texture);
      map.colorSpace = THREE.SRGBColorSpace;
      map.flipY = false;
      map.wrapS = map.wrapT = THREE.RepeatWrapping;
      mesh.material = new THREE.MeshLambertMaterial({ map, side: THREE.DoubleSide });
    }
    group.add(mesh);
  }
  return group;
}
